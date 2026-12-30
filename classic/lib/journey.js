  // 岸 · 潮汐。计划与状态只以 World 快照为准，图片在本机绘制。
  var journey = document.getElementById('journey');
  var tabs = document.getElementById('tabs');
  var footer = document.querySelector('footer');
  var journeyState = { tab:'chat', snapshot:null, day:'', nowDay:'', serial:0, status:'connecting', scroll:0 };
  function el(tag, cls, value) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (value != null) node.textContent = value;
    return node;
  }
  function button(label, action, cls) {
    var b = el('button', cls, label);
    b.type = 'button'; b.addEventListener('click', action); return b;
  }
  async function shoreRead(path) {
    if (sample) return sample.read(path);
    var dayLink=false;
    if(path==='snapshot') {
      try {dayLink=JSON.parse(document.body.dataset.dayLink).includes(currentWorld());} catch {}
    }
    var cancel = new AbortController();
    var timer = setTimeout(function(){ cancel.abort(); }, 12000);
    try {
      var library=false;
      try{library=JSON.parse(document.body.dataset.library).includes(currentWorld())}catch{}
      var r = await fetch(dayLink ? 'day-view' : (library&&/^(memory\/|diary\?|photos\?)/.test(path)?'library/':'w/console/') + path, {cache:'no-store', signal:cancel.signal});
      if (r.status === 404 && path.startsWith('diary?')) return {};
      if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? 'World 未授权读取' : '读取失败 · ' + r.status);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  function stamp(iso, format) {
    var date = iso == null ? new Date() : new Date(iso);
    if (!Number.isFinite(+date)) return '';
    var zone = journeyState.snapshot?.timeZone;
    try {
      var options = {timeZone:zone || undefined, hourCycle:'h23', year:'numeric', month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',weekday:'short'};
      var bits = {};
      new Intl.DateTimeFormat('zh-CN',options).formatToParts(date).forEach(p => { bits[p.type] = p.value; });
      if (format === 'date') return bits.month + '月' + bits.day + '日  ' + bits.weekday;
      if (format === 'time') return bits.hour + ':' + bits.minute;
      return [bits.year,bits.month,bits.day].join('-');
    } catch { return format === 'time' ? date.toISOString().slice(11,16) : date.toISOString().slice(0,10); }
  }
  function worldDay(iso) { return stamp(iso); }
  function worldTime(iso) { return iso ? stamp(iso,'time') : '—'; }
  function safeDay(day, delta) {
    return new Date(Date.parse(day + 'T12:00:00Z') + delta*86400000).toISOString().slice(0,10);
  }
  function dayPhase(iso) {
    var h = Number(stamp(iso,'time').split(':')[0]);
    return h < 5 || h >= 20 ? 2 : h < 8 || h >= 16 ? 1 : 0;
  }

  // Original scalable seascape. Reused for the clock and for high-resolution local PNGs.
  function seascape(phase, id) {
    var colors = [
      ['#347da8','#72c4dc','#fff1cf','#56b6c9','#155575','#4a95a9','#235679','#103e59','#fff9cd'],
      ['#48518b','#ed8991','#ffdb9c','#e88c7a','#444378','#996784','#483e69','#202e55','#fff2bc'],
      ['#101d48','#315694','#87bbd3','#407da3','#0f224a','#365b89','#1e3966','#0a1b37','#fff5ce']
    ][phase];
    var [high,mid,low,foam,deep,far,rock,land,sun] = colors;
    var seed = 3801;
    function rnd(n) { seed = seed * 16807 % 2147483647; return Math.floor(seed/2147483647*n); }
    function ramp(name, a,b,c) {
      return '<linearGradient id="'+id+name+'" x2="0" y2="1"><stop stop-color="'+a+'"/><stop offset=".68" stop-color="'+b+'"/><stop offset="1" stop-color="'+c+'"/></linearGradient>';
    }
    function paint(name) { return 'url(#'+id+name+')'; }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="400" viewBox="0 0 960 400" preserveAspectRatio="xMidYMid slice">'+
      '<defs>'+ramp('sky',high,mid,low)+ramp('water',foam,deep,land)+
      '<linearGradient id="'+id+'fade"><stop stop-color="#071f44" stop-opacity=".78"/><stop offset=".56" stop-color="#15264d" stop-opacity="0"/></linearGradient>'+
      '<radialGradient id="'+id+'light"><stop stop-color="#ffdf90" stop-opacity=".8"/><stop offset="1" stop-color="#ffdc90" stop-opacity="0"/></radialGradient></defs>'+
      '<path fill="'+paint('sky')+'" d="M0 0h960v252H0z"/>';
    var cy = [117,188,109][phase];
    if (phase === 2) for(var i=0; i<104; i++) svg += '<circle fill="white" opacity=".'+(3+rnd(7))+'" cx="'+rnd(960)+'" cy="'+rnd(190)+'" r="'+(0.7+rnd(3)*0.55)+'"/>';
    svg += '<circle cx="542" cy="'+cy+'" r="166" fill="'+paint('light')+'"/><circle cx="542" cy="'+cy+'" r="42" fill="'+sun+'"/>';
    for(var j=0;j<14;j++) {
      var x=rnd(1080)-175, y=76+rnd(132), w=rnd(162)+22;
      svg += '<path fill="'+sun+'" opacity="'+(phase===2?.07:.28)+'" d="M'+x+' '+y+'l'+w+' -4 42 5 -55 2 -22 3 -65 -2z"/>';
    }
    svg += '<path d="M0 191L80 167 169 194 230 180 325 222 364 213 386 218 423 212 475 233 553 247 607 236 647 225 670 228 795 173 841 190 917 144 960 155V260H0Z" fill="'+far+'" opacity=".72"/>'+
      '<path d="M0 218L80 202 166 211 198 224 255 217 332 235 416 238 457 248H0Z" fill="'+rock+'"/>'+
      '<path d="M0 248H960V400H0Z" fill="'+paint('water')+'"/>';
    for (var k=0;k<200;k++){
      var shine=k<56, wy=rnd(157);
      var wx=shine?538+rnd(35+wy)-((35+wy)/2):rnd(960);
      svg+='<path fill="'+(shine?sun:'#bceaf6')+'" opacity="'+(shine?.3+rnd(6)/10:.06+rnd(23)/100)+'" d="M'+Math.round(wx)+' '+(248+wy)+'l'+(5+rnd(shine?43:67))+' -1 -8 '+(2+rnd(3))+'z"/>';
    }
    svg+='<path d="M960 144L925 151 883 181 849 183 811 210 723 214 689 237 659 241 617 273 594 277 637 284 771 278 856 299 960 296Z" fill="'+rock+'"/>'+
      '<path d="M681 246L728 214 826 198 889 189 960 145 960 400H704L761 368 752 340 798 318 810 285 851 275 799 240 766 266 711 268 742 239Z" fill="'+land+'"/>'+
      '<path d="M960 338L875 308 778 324 741 350 703 361 668 384 596 400H960Z" fill="'+land+'"/>'+
      '<g transform="translate(722 95)"><path d="M-13 35H13L24 127 -24 129Z" fill="#ffe9c1"/><path d="M0 35H13L24 127 6 126Z" fill="#bf9e96"/>'+
      '<path d="M-15 53H15L18 75H-18ZM-20 94H20L23 113H-22Z" fill="#d55244"/><path fill="'+land+'" d="M-22 29h44v7h-44zM-20 11L-3 0V-13H1V0L20 11ZM-14 11H14V30H-14Z"/>'+
      '<path fill="#fff2a7" d="M-11 14H10V27H-11Z"/><path d="M-53 100h31v26h-31z" fill="#f8d6a3"/><path d="M-61 102l20-17 22 17Z" fill="#ab4143"/>'+
      '<path d="M-5 127v-9h8v9M-47 122v-12h7v12M-6 87v-7h6v7M-4 50v-8h5v8" fill="'+land+'"/>'+
      '<circle cy="20" r="38" fill="'+paint('light')+'"/><path class="beam" d="M0 20L-329 -22 -326 53Z" fill="#fff5bb" opacity=".18"/></g>';
    for (var t=0;t<15;t++) {
      var tx = 790+rnd(190), ty = 220 - Math.round((tx-790)*0.39);
      svg+='<path d="M'+tx+' '+ty+'l9 -'+(20+rnd(34))+' 11 39Z" fill="'+land+'"/>';
    }
    svg+='<g class="sail" transform="translate(415 275)"><path d="M-35 0h64l-13 10h-42Z" fill="'+land+'"/><path d="M-3 -62L-3 -5 -31 -5Z" fill="#fff2d8"/><path d="M1 -47L24 -6 1 -6Z" fill="#ff8e64"/><path d="M-1 -64L19 -62 -1 -56Z" fill="#ff633f"/></g>';
    for (var q of [[380,124,1],[424,105,.65],[456,143,.54]]) svg+='<path transform="translate('+q[0]+' '+q[1]+') scale('+q[2]+')" fill="'+land+'" d="M-22 -7Q-7 -6 0 1Q5 -7 21 -11 5 -2 0 7 -8 -3 -22 -7"/>';
    return svg+'<path fill="'+paint('fade')+'" d="M0 0H960V400H0Z"/></svg>';
  }
  function planView(snap) {
    var today = snap && worldDay(snap.now);
    var plan = snap?.life?.dayPlan;
    var rows = plan?.day === today && Array.isArray(plan.items) ? plan.items.filter(x=>x && x.at && worldDay(x.at)===today) : null;
    var alarm = snap?.life?.alarm;
    var next = snap?.running && alarm?.at && Number.isFinite(Date.parse(alarm.at)) ? alarm : null;
    var collision = next && rows?.find(x=>Math.floor(Date.parse(x.at)/60000)===Math.floor(Date.parse(next.at)/60000));
    var label = next ? (worldDay(next.at)===today ? '' : worldDay(next.at).slice(5)+' ') + worldTime(next.at) : '';
    var note = collision?.status === 'overridden' ? collision.effectiveNote || next.note : next?.note;
    if (next && !note) note = next.source === 'fallback' ? '晨间唤醒' : '下一次提醒';
    return { rows, next, label, note, collision };
  }
  function planSection(snap, compact) {
    var {rows,next,label,note,collision} = planView(snap);
    var panel = el('section', compact ? 'plan compact' : 'journey-card plan');
    var head = el('div','plan-head');
    head.append(el('h2','', '今日安排'));
    if(compact) head.append(button('详情  ›', openToday));
    else if (snap?.schedule?.wake && snap.schedule.review) head.append(el('small','',snap.schedule.wake+' 起床 · '+snap.schedule.review+' 回顾'));
    panel.append(head);
    if (!snap) {
      panel.append(el('p','quiet', journeyState.status==='offline'?'没有读到 World 的安排':'正在读取安排…'));
      return panel;
    }
    if(!snap.running) panel.append(el('p','quiet','生活线已暂停'));
    if(next && !collision) {
      var extra=el('div','next-alarm');
      extra.append(el('b','',label),el('span','',note),el('small','',next.source === 'fallback'?'晨间':'下次唤醒'));
      panel.append(extra);
    }
    if (!rows?.length) panel.append(el('p','quiet',rows?'今天留白，没有预定安排。':'今天还没读到日程。'));
    var labels={pending:'待唤醒',delivered:'已唤醒',overridden:'临时优先',skipped:'不再唤醒'};
    (rows || []).forEach(function(row){
      var line = el('div','plan-row');
      line.dataset.state = row.status || '';
      var name = el('div');
      name.append(el('span','',row.status==='overridden' ? row.effectiveNote || row.note : row.note));
      if (row.status==='overridden') name.append(el('small','', '原定 · '+row.note));
      if (row.status==='skipped' && !compact) name.append(el('small','', row.label || '当前作息下不再唤醒'));
      line.append(el('time','',worldTime(row.at)),name,el('em','',labels[row.status] || row.label || '未标记'));
      if (row === collision) line.classList.add('current');
      panel.append(line);
    });
    return panel;
  }
  function openToday() {
    journeyState.day = journeyState.nowDay;
    navigate('day');
  }
  function drawClock() {
    var snap=journeyState.snapshot;
    var iso = snap?.now || new Date();
    var art=document.getElementById('sea-art'), phase=dayPhase(iso);
    if (art.dataset.phase !== String(phase)) {
      art.innerHTML=seascape(phase,'coast');
      art.dataset.phase=phase;
    }
    document.getElementById('sea-date').textContent = stamp(iso,'date')+(snap ? '' : ' · 本机');
    document.getElementById('sea-time').textContent = stamp(iso,'time');
    var view=planView(snap);
    document.getElementById('sea-next').textContent = view.next ? view.label+'  '+view.note : snap ? (snap.running?'看看今天  ›':'生活线已暂停') : journeyState.status==='offline'?'未连上世界  ›':'正在连接…';
    var rail=document.getElementById('rail-plan');
    rail.replaceChildren(planSection(snap,true));
    var current = journey.querySelector('.plan');
    if(current) current.replaceWith(planSection(snap,false));
  }
  function updateWorldClock(snap) {
    if (snap?.worldId && !sample && snap.worldId!==currentWorld()) throw new Error('世界已切换，请刷新连接');
    if (!snap || !snap.now || !Number.isFinite(Date.parse(snap.now))) {coastOffline();return;}
    var previous=journeyState.nowDay;
    if (journeyState.snapshot && Date.parse(snap.now)<Date.parse(journeyState.snapshot.now)) return;
    journeyState.snapshot=snap; journeyState.status='ok';
    journeyState.nowDay=worldDay(snap.now);
    var rollover = previous && previous!==journeyState.nowDay && journeyState.day===previous;
    if (!journeyState.day || rollover) journeyState.day=journeyState.nowDay;
    drawClock();
    if (rollover && journeyState.tab==='day') renderToday();
  }
  function coastOffline() {
    journeyState.snapshot=null; journeyState.status='offline';
    drawClock();
  }
  function shoreDraft(value) {
    if(!sample) return appendDraft(value);
    navigate('chat'); input.value += (input.value?'\n':'')+value; autosize(); input.focus();
  }
  function showWelcome() {
    if (log.children.length) return;
    var welcome=el('div'); welcome.id='welcome';
    welcome.append(el('b','','想从哪里聊起？'));
    ['今天有什么想做的事？','还记得我们上次聊到哪儿了吗？'].forEach(q=>welcome.append(button(q,()=>shoreDraft(q))));
    log.append(welcome);
  }
  function navigate(name) {
    if(name==='more') return sample ? sample.more() : openSheet('menu');
    if (!name) name='chat';
    if (liveOpen) toggleLivePanel();
    if(journeyState.tab==='chat') journeyState.scroll=log.scrollTop;
    journeyState.tab=name; journeyState.serial++;
    var chat=name==='chat';
    document.getElementById('app').dataset.tab=name;
    log.hidden=footer.hidden=!chat; journey.hidden=chat;
    tabs.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-current',b.dataset.tab===name?'page':'false'));
    journey.replaceChildren(); journey.scrollTop=0;
    if (chat) {
      var unread=document.getElementById('unread');
      log.scrollTop=unread.hidden ? journeyState.scroll : log.scrollHeight;
      unread.hidden=true;
    }
    if (name==='day') renderToday();
    if (name==='memory') renderMemory();
  }
  function harborAvatar(src) {
    // The source archive contains three stills. Use the same space as the optional pet frames.
    var friend=button('',function(){
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches && friend.animate)
        friend.animate([{transform:'translateY(0)'},{transform:'translateY(-9px) rotate(7deg)'},{transform:'translateY(0)'}],{duration:450});
    });
    var img=el('img');img.alt='';img.src=src;
    friend.id='sea-friend';friend.setAttribute('aria-label','跟她打招呼');
    friend.append(img);document.getElementById('sky').append(friend);
  }
  function mountCoast() {
    tabs.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>navigate(b.dataset.tab));
    document.getElementById('clock-face').onclick=openToday;
    document.getElementById('write-card').onclick=()=>postcard('');
    var bar=document.getElementById('live-bar');
    bar.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();bar.click();}});

    var root=document.documentElement, vv=window.visualViewport;
    var base=0, width=0;
    function fit() {
      if(vv && vv.scale>1.03) return;
      var h=Math.floor(vv?.height || innerHeight);
      if (Math.abs(width-innerWidth)>40) { width=innerWidth; base=0; }
      base=Math.max(base,h,innerHeight);
      var focus=document.activeElement?.matches('textarea,input,[contenteditable="true"]');
      var keyboard=focus && (base-h>90 || h<440);
      var bottom=log.scrollHeight-log.clientHeight-log.scrollTop<36;
      root.style.setProperty('--view',h+'px');
      root.style.setProperty('--pan',(vv?.offsetTop || 0)+'px');
      root.classList.toggle('typing',!!keyboard);
      root.classList.toggle('short',h<500);
      var tip=document.getElementById('layout-tip');
      if(tip)tip.textContent='当前可用区域 '+innerWidth+' × '+h+'。手势条挡住底部时可增加留白。专心聊天会收起海景和侧栏。';
      if(bottom && !log.hidden) log.scrollTop=log.scrollHeight;
    }
    ['resize','focusin','focusout'].forEach(event=>window.addEventListener(event,()=>requestAnimationFrame(fit)));
    vv?.addEventListener('resize',fit); vv?.addEventListener('scroll',fit);
    drawClock(); navigate('chat'); fit();
  }
  function journeyHead(title, sub) {
    var head=el('div','journey-head');
    var names=el('div');
    names.append(el('h1','',title),el('div','sub',sub));
    head.append(names); journey.append(head);
    return head;
  }
  function readingPanel(title) {
    var block=el('section','journey-card');
    block.append(el('h2','',title));
    journey.append(block);
    return block;
  }
  async function renderToday() {
    var key=++journeyState.serial;
    journey.replaceChildren(el('p','journey-loading','正在读取这一天…'));
    var snap, reason;
    try {
      snap=await shoreRead('snapshot');
      if(key!==journeyState.serial) return;
      if (!snap?.now || !Number.isFinite(Date.parse(snap.now))) throw new Error('没有读到世界时间');
      updateWorldClock(snap);
      snap=journeyState.snapshot;
    } catch(e) {
      if (key!==journeyState.serial) return;
      reason=e.message; coastOffline();
    }
    if (key!==journeyState.serial) return;
    journey.replaceChildren();
    if(!snap) {
      journeyHead('今天','World 暂时不可用');
      journey.append(el('p','quiet',reason),button('重新读取',renderToday,'sea-button'));
      return;
    }
    if (snap.dayOnly) journeyState.day=journeyState.nowDay;
    var d=journeyState.day, today=d===journeyState.nowDay;
    var head=journeyHead(today?'今天':'那一天',d+' · '+(snap.timeZone || '本地时间'));
    if (snap.dayOnly) {
      head.append(button('刷新',openToday,'sea-button'));
      journey.append(planSection(snap,false),el('p','quiet','这个世界只向岸共享今日安排。日记和活动可在已登录的 World 控制台查看。'));
      return;
    }
    var controls=el('div','journey-actions');
    function go(delta){ journeyState.day=safeDay(d,delta); renderToday(); }
    var before=button('‹',()=>go(-1)),after=button('›',()=>go(1));
    before.setAttribute('aria-label','前一天');after.setAttribute('aria-label','后一天');after.disabled=today;
    controls.append(before,button(today?'刷新':'今天',openToday),after);head.append(controls);
    if(today) {
      journey.append(planSection(snap,false));
      var meta = el('div','journey-meta');
      var cost=snap.budget?.today?.yuan, wake=snap.life?.recentWakes?.[0], turns=snap.memory?.turns;
      for(var pair of [[cost==null?'—':'¥'+Number(cost).toFixed(2),'今日用量'],[worldTime(wake?.deliveredAt || wake?.scheduledAt),'最近唤醒'],[turns ?? '—','近期记忆轮数']]){
        var stat=el('div','journey-stat');stat.append(el('b','',pair[0]),el('span','',pair[1]));meta.append(stat);
      }
      journey.append(meta);
    }
    var diary=readingPanel('这天的日记'), acts=readingPanel('世界留下的脚印');
    function populate(box, path, draw) {
      var loading=el('p','quiet','读取中…');box.append(loading);
      shoreRead(path).then(function(result){
        if(key!==journeyState.serial) return;
        draw(result); loading.remove();
      }).catch(function(e){loading.textContent=e.message+'，可重新加载这一天。';});
    }
    populate(diary,'diary?date='+d,function(data){
      if(!data?.text) {diary.append(el('p','quiet','这天没有日记。'));return;}
      var content=el('div','journey-diary',data.text);
      var more=button('展开全文',function(){more.textContent=content.classList.toggle('unfold')?'收起':'展开全文';});
      diary.append(content,more,button('做成漂流笺',()=>postcard(data.text,d)));
      requestAnimationFrame(()=>{more.hidden=content.scrollHeight<=content.clientHeight+1;});
    });
    populate(acts,'activity?day='+d,function(data){
      var items=Array.isArray(data)?data:data?.items;
      if(!items?.length){ acts.append(el('p','quiet','这天还没有活动记录。'));return; }
      // Each bar represents an actual local hour. Combine two adjacent hours for touch targets.
      var all=items, groups=Array.from({length:12},()=>[]);
      for(var a of all) {
        var hour=Number(worldTime(a.time).slice(0,2));
        if(Number.isFinite(hour) && hour>=0 && hour<24)groups[Math.floor(hour/2)].push(a);
      }
      var strip=el('div','tide-plot'), which=el('div','tide-key');
      var max=Math.max(...groups.map(g=>g.length),1);
      var chosen=-1;
      var list=el('ol','journey-list'),count=0;
      var caption=el('div','quiet','全天 · '+all.length+' 条活动');
      if (all.length>1) {
        groups.forEach(function(group,index){
          var from=String(index*2).padStart(2,'0')+':00', to=String(index*2+2).padStart(2,'0')+':00';
          var bar=button('',function(){
            chosen=chosen===index?-1:index;
            items=chosen===-1?all:group;count=0;list.replaceChildren();
            Array.from(strip.children).forEach((node,i)=>node.setAttribute('aria-pressed',String(i===chosen)));
            caption.textContent=(chosen===-1?'全天':from+' – '+to)+' · '+items.length+' 条活动';
            reset.hidden=chosen===-1;page();
          });
          bar.setAttribute('aria-label',from+' 到 '+to+'，'+group.length+' 条活动');
          bar.setAttribute('aria-pressed','false');bar.disabled=!group.length;
          var wave=el('i');wave.style.height=(group.length?8+36*Math.sqrt(group.length/max):3)+'px';
          bar.append(wave);strip.append(bar);
        });
        var reset=button('查看全天',()=>strip.children[chosen]?.click());
        reset.hidden=true;
        var scale=el('div','tide-key');
        ['00','06','12','18','24'].forEach(t=>scale.append(el('small','',t)));
        which.append(caption,reset);acts.append(strip,scale,which);
      }
      var more=button('再看一些',page);
      function page(){
        items.slice(count,count+12).forEach(function(entry){
          var row=el('li'), body=el('div');
          var summary=entry.summary;
          if(typeof summary==='string' && summary.startsWith('{')){
            try{ var one=JSON.parse(summary); summary=one.text || one.summary || summary; }catch{}
          }
          body.append(el('div','event-title',summary || entry.tool || '活动'));
          if(entry.status && entry.status!=='ok')body.append(el('div','event-note',entry.status));
          row.append(el('time','',worldTime(entry.time)),body);list.append(row);
        });
        count+=12;more.hidden=count>=items.length;
      }
      acts.append(list,more);page();
    });
    if(today) {
      var photos=readingPanel('最近留下的照片');
      populate(photos,'photos?limit=8&offset=0',function(data){
        var entries=data?.photos || data?.items || [];
        if(!entries.length){ photos.remove(); return; }
        var grid=el('div','journey-photos');
        entries.slice(0,8).forEach(function(photo){
          var img=el('img');img.alt=photo.description || '相册照片';img.loading='lazy';
          img.src=withWorld('w/console/photo?id='+encodeURIComponent(photo.id));grid.append(img);
        });
        photos.append(grid);
      });
    }
  }
  function renderMemory() {
    journeyHead('记忆拾光','按原话、日记里的感受，或一页认识查找');
    var search=el('form','memory-search');
    var box=el('input');box.type='search';box.autocomplete='off';box.setAttribute('aria-label','记忆关键词');
    var go=el('button','','搜索');go.type='submit';
    var kinds=el('div','memory-kinds');
    var results=el('section','journey-card');results.id='memory-results';
    var detail=el('section','journey-card memory-detail');detail.id='memory-detail';detail.hidden=true;
    search.append(box,go);journey.append(search,kinds,detail,results);
    var filter='', last=0;
    var labels={'':'全部',conversation:'聊天',diary:'日记',wiki:'认识',feeling:'感受'};
    function promptMemory(){
      last++;detail.hidden=true;results.hidden=false;
      box.placeholder=filter==='feeling'?'例如，安心、想念…':'输入关键词…';
      var browse=button('翻翻最近的记忆',()=>{box.value='';start();});
      results.replaceChildren(el('p','quiet',filter==='feeling'?'只查她在日记里写下的感受。':'记得一两个词，就能开始找。'));
      if(filter!=='feeling') results.append(browse);
      for (var b of kinds.children) b.setAttribute('aria-pressed',String(b.dataset.filter===filter));
    }
    Object.keys(labels).forEach(function(key){
      var b=button(labels[key],()=>{filter=key;promptMemory();if(box.value.trim())start();});
      b.dataset.filter=key;kinds.append(b);
    });
    promptMemory();
    search.onsubmit=function(e){e.preventDefault();box.blur();start();};
    function start(){
      var q=box.value.trim();
      if(filter==='feeling' && !q){promptMemory();box.focus();return;}
      var params=new URLSearchParams({limit:'8',kinds:filter==='feeling'?'diary':filter||'conversation,diary,wiki'});
      if(q)params.set(filter==='feeling'?'feeling':'query',q);
      find(params);
    }
    async function find(params, cursor) {
      var rev=++last;detail.hidden=true;results.hidden=false;
      if(!cursor) results.replaceChildren();
      var loading=el('p','quiet','正在翻记忆…');results.append(loading);
      var next=new URLSearchParams(params);
      if(cursor)next.set('cursor',cursor);
      try {
        var data=await shoreRead('memory/find?'+next);
        if(rev!==last || !results.isConnected)return;
        loading.remove();
        if(!data.items?.length)results.append(el('p','quiet','没有找到相关片段。'));
        (data.items||[]).forEach(function(item){
          var hit=button('',()=>read(item,hit),'memory-hit');
          hit.append(el('div','memory-time',[labels[item.kind]||'记忆',item.time?worldDay(item.time):''].filter(Boolean).join('  ·  ')));
          hit.append(el('div','memory-title',item.title || labels[item.kind]),el('div','memory-excerpt',item.excerpt || '查看原文'));
          results.append(hit);
        });
        if(data.nextCursor){
          var more=button('继续翻看'+(data.remaining?' · 还有 '+data.remaining+' 条':''),()=>{more.remove();find(params,data.nextCursor);});
          results.append(more);
        }
      } catch(e){loading.textContent=e.message+'，请重新搜索。';}
    }
    function read(item,hit){
      var rev=++last, original=journey.scrollTop;
      detail.hidden=false;detail.replaceChildren(el('h2','',item.title || '记忆原文'));
      results.hidden=true;
      var tools=el('div','memory-tools'),pre=el('pre','','读取中…');
      var close=button('返回',()=>{last++;detail.hidden=true;results.hidden=false;hit.focus({preventScroll:true});journey.scrollTop=original;});
      var content='';
      tools.append(close,button('引用到输入框',()=>shoreDraft('「'+(item.excerpt||Array.from(content).slice(0,300).join(''))+'」')),button('漂流笺',()=>postcard(content||item.excerpt,item.time?worldDay(item.time):null)));
      var more=button('继续阅读',()=>load(Number(more.dataset.offset)));more.hidden=true;
      detail.append(tools,pre,more);journey.scrollTop=0;
      async function load(offset) {
        more.disabled=true;
        try{
          var data=await shoreRead('memory/read?ref='+encodeURIComponent(item.ref)+'&offset='+offset+'&limit=4000');
          if(rev!==last)return;
          content+=data.content || '';pre.textContent=content || item.excerpt || '这条没有正文。';
          more.hidden=!(Number.isSafeInteger(data.nextOffset)&&data.nextOffset>offset);
          more.dataset.offset=data.nextOffset;
        }catch(e){ if(rev===last) pre.textContent=(content||item.excerpt||'')+'\n'+e.message+'，原文未读完。'; }
        finally{more.disabled=false;}
      }
      load(0);
    }
  }
  // 无第三方字体、无图片上传。预览所见即 PNG，内容太长时要求手动选择片段。
  function postcard(source, date) {
    var shade=el('div','letter-shade');
    shade.setAttribute('role','dialog');shade.setAttribute('aria-modal','true');shade.setAttribute('aria-label','漂流笺');
    var trigger=document.activeElement;
    var panel=el('div','letter-panel'), top=el('div','letter-top');
    function leave(){shade.remove();trigger?.focus({preventScroll:true});}
    top.append(el('h2','','漂流笺'),button('关闭',leave));
    var txt=el('textarea');txt.rows=3;txt.placeholder='写一句想留住的话…';txt.setAttribute('aria-label','笺上文字');
    txt.value=source || '';
    var art=el('img','letter-image');art.alt='海岸明信片预览';
    var phases=el('div','memory-kinds');
    var phase=dayPhase(journeyState.snapshot?.now);
    var themes=typeof artBook==='object'?Object.keys(artBook):[];
    ['晴海','落霞','星夜',...themes.slice(0,4).map(id=>artBook[id].name)].forEach(function(name,i){ phases.append(button(name,()=>{phase=i;draw();})); });
    if(themes.length>4){
      var more=el('select','letter-scenery');more.setAttribute('aria-label','更多风景');
      more.append(new Option('更多风景',''));
      themes.slice(4).forEach((id,i)=>{
        var r=atlasById[id];
        if(!r.rare||mailState&&!locked(r,mailState))more.append(new Option(r.place,i+7));
      });
      more.onchange=()=>{if(more.value){phase=Number(more.value);draw();}};
      phases.append(more);
    }
    var info=el('div','letter-note');info.setAttribute('role','status');
    var save=el('a','sea-button','保存 PNG'); save.download='岸-'+(date||journeyState.nowDay||worldDay())+'.png';
    var actions=el('div','letter-bottom');
    var quote=button('放入草稿',()=>{leave();shoreDraft(txt.value.trim());});
    save.onclick=e=>{if(typeof nativeImage==='function'&&nativeImage(save.href))e.preventDefault();};
    actions.append(quote,save);
    panel.append(top,art,phases,txt,info,actions);shade.append(panel);
    document.getElementById('app').append(shade);
    shade.onkeydown=function(e){
      if(e.key==='Escape')leave();
      if(e.key!=='Tab')return;
      var fields=Array.from(panel.querySelectorAll('button:not(:disabled),textarea,a[href]'));
      if(e.shiftKey && fields[0]===document.activeElement){e.preventDefault();fields[fields.length-1].focus();}
      else if(!e.shiftKey && fields[fields.length-1]===document.activeElement){e.preventDefault();fields[0].focus();}
    };
    var version=0;
    function draw(){
      if(more&&phase<7)more.value="";
      var key=++version;
      Array.from(phases.children).forEach((b,i)=>b.setAttribute('aria-pressed',String(i===phase)));
      save.removeAttribute('href');quote.disabled=!txt.value.trim();
      var canvas=el('canvas');canvas.width=1200;var extra=phase>=3?257:0;canvas.height=1340+extra;
      var g=canvas.getContext('2d');
      var font='"Microsoft YaHei","PingFang SC",sans-serif';
      g.fillStyle='#fffaf0';g.fillRect(0,0,1200,canvas.height);g.save();g.translate(0,extra);
      g.fillStyle='#203e50';g.font='48px '+font;
      var lines=[], line='', value=txt.value.trim();
      for(var ch of value){
        if(ch==='\n' || g.measureText(line+ch).width>990){
          lines.push(line);line='';
          if(lines.length>=7)break;
        }
        if(ch!=='\n')line+=ch;
      }
      var tooLong=lines.length>=7;
      if(line)lines.push(line);
      if(tooLong) lines[6]=Array.from(lines[6]).slice(0,17).join('')+'…';
      lines.forEach((s,i)=>g.fillText(s,100,689+i*75));
      g.fillStyle='#be5d44';g.font='bold 40px '+font;g.fillText('岸   /   漂流笺',100,1241);
      g.fillStyle='#506b7c';g.font='36px '+font;g.textAlign='right';g.fillText((date||journeyState.nowDay||worldDay()).split('-').join('  .  '),1100,1241);
      g.strokeStyle='#d9cdbb';g.lineWidth=2;g.beginPath();g.moveTo(100,1160);g.lineTo(1100,1160);g.stroke();
      info.textContent=tooLong?'超出 7 行，请选一小段再保存。':value?'仅在本机生成。也可长按图片或截图保存。':'写下文字后就能保存。';
      quote.disabled=tooLong||!value;
      var scene=new Image();
      scene.onload=function(){
        if(key!==version || !shade.isConnected)return;
        g.restore();g.drawImage(scene,40,40,1120,490+extra);
        art.src=canvas.toDataURL('image/png');
        if(!tooLong && value)save.href=art.src;
      };
      scene.onerror=()=>{if(key===version) info.textContent='此浏览器无法绘制图片。';};
      scene.src=phase>=3?artSource(themes[phase-3]):'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(seascape(phase,'letter'));
    }
    txt.oninput=draw;draw();top.querySelector('button').focus({preventScroll:true});
  }


