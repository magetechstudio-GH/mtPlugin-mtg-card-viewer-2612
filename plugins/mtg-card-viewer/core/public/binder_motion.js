'use strict';

// Flights share their source picture's load and keep its text until art arrives.
// Dialog content is in the browser top layer, return flights are in the page.
function createPocketMotion(dialog) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let active, transferring = false;
  function stop() {
    if (!active) return;
    const scene = active;
    active = null;
    for (const animation of scene.animations) animation.cancel();
    scene.layer.remove();
    pruneImages();
  }
  document.addEventListener('pointerdown',stop,true);
  window.addEventListener('resize',stop);
  reduced.addEventListener('change',stop);
  document.addEventListener('scroll',e => {
    if (active && active.scrolls.get(e.target) !== e.target.scrollTop) stop();
  },true);
  function run(kind,draw) {
    stop();
    if (!dialog.animate) return;
    const layer = el('div','','pocket-motion');
    layer.dataset.motion = kind;
    layer.inert = true; layer.setAttribute('aria-hidden','true');
    (kind === 'gather' ? document.body : dialog).append(layer);
    const scrolls = new Map([dialog.querySelector('.grid-wrap'),$('groups').querySelector('.folio-stage'),$('stock-grid')]
      .filter(Boolean).map(n => [n,n.scrollTop]));
    const scene = active = {layer,animations:[],scrolls,flights:new Map()};
    draw();
    Promise.allSettled(scene.animations.map(a => a.finished)).then(() => { if (active === scene) stop(); });
  }
  function play(node,frames,duration,delay = 0,easing = 'ease-out') {
    active.animations.push(node.animate(frames,{id:'pocket-motion',duration,delay,easing,fill:'both'}));
  }
  function glow(node,delay) {
    play(node,[{}, {boxShadow:'0 0 0 2px #f2c15a, 0 0 18px #f2c15a99'}, {}],170,delay);
  }
  function fly(art,role,from,to,duration,delay,arc,z) {
    if (!from.width || !to.width) return;
    const card = art.cloneNode(true);
    active.flights.set(art,card);
    card.className = 'picture pocket-flight';
    card.dataset.flight = role;
    Object.assign(card.style,{left:from.left+'px',top:from.top+'px',width:from.width+'px',height:from.height+'px',zIndex:z});
    active.layer.append(card);
    const dx = to.left-from.left+(to.width-from.width)/2;
    const dy = to.top-from.top+(to.height-from.height)/2;
    const tilt = Math.max(-10,Math.min(10,dx/36)) || -4;
    const frames = Array.from({length:17},(_,i) => {
      const t = i/16, bend = 4*t*(1-t), scale = 1+(to.width/from.width-1)*t;
      const opacity = role === 'out' ? Math.min(1,(1-t)*10) : role === 'in' || role === 'deal' && delay ? Math.min(1,t*8) : 1;
      return {opacity,transform:'translate('+dx*t+'px,'+(dy*t+arc*bend)+'px) rotate('+tilt*bend+'deg) scale('+scale+')'};
    });
    play(card,frames,duration,delay,role === 'gather' ? 'ease-in' : 'ease-out');
  }
  function fan(grid,returning) {
    const bounds = grid.parentNode.getBoundingClientRect();
    return Array.from(grid.querySelectorAll('.tray-art'),art => {
      const box = art.getBoundingClientRect();
      if (box.bottom <= bounds.top || box.top >= bounds.bottom) {
        if (!returning) return null;
        box.y = box.bottom <= bounds.top ? bounds.top : bounds.bottom-box.height;
      }
      return {art,box};
    }).filter(Boolean);
  }
  function open(origin,grid) {
    if (!origin?.width || !dialog.animate) return;
    run('open',() => {
      if (!reduced.matches) {
        const cards = fan(grid,false);
        cards.forEach(({art,box},i) => {
          const delay = i*Math.min(32,225/cards.length);
          fly(art,'deal',origin,box,270,delay,-28-6*(i%4),cards.length-i);
          play(art,{opacity:[0,0,1],offset:[0,.98,1]},270+delay);
        });
      } else play(grid,{opacity:[.4,1]},120);
      glow(grid.children[0],reduced.matches ? 0 : 260);
    });
  }
  function gather(home,grid) {
    if (!home || !dialog.animate) return;
    const end = home.getBoundingClientRect();
    if (!end.width) return;
    const cards = fan(grid,true);
    return () => run('gather',() => {
      if (reduced.matches) { play(home,{opacity:[.45,1]},120); glow(home,0); return; }
      const step = Math.min(26,100/cards.length);
      cards.forEach(({art,box},i) => {
        fly(art,'gather',box,end,230,(cards.length-1-i)*step,-28-6*(i%4),cards.length-i);
      });
      play(home,{opacity:[0,0]},230+(cards.length-1)*step);
    });
  }
  function capture(tray,candidate) {
    if (!dialog.animate) return;
    candidate.scrollIntoView({block:'nearest'});
    transferring = true;
    const old = tray.querySelector('.tray-art'), picked = candidate.querySelector('.picture');
    return {old,from:old.getBoundingClientRect(),picked,start:picked.getBoundingClientRect()};
  }
  function visibleDock(node) {
    const box = node?.getBoundingClientRect();
    if (!box?.width || !box.height) return;
    const x = box.left+box.width/2, y = box.top+box.height/2;
    if (x > 0 && x < window.innerWidth && y > 0 && y < window.innerHeight) return box;
  }
  function returnToPool(old,from) {
    const dock = visibleDock($('scope-pool')) || visibleDock($('groups').querySelector('.warehouse-link')) ||
      visibleDock($('pocket-add'));
    if (!dock) return;
    const width = dock.height*63/88;
    const home = {top:dock.top,left:dock.left+(dock.width-width)/2,width,height:dock.height};
    const dockLabel = el('span','未入册','pocket-dock');
    Object.assign(dockLabel.style,{left:dock.left+'px',top:dock.top+'px',width:dock.width+'px',height:dock.height+'px'});
    active.layer.append(dockLabel);
    play(dockLabel,{opacity:[1,1,0],offset:[0,.8,1]},470);
    fly(old,'out',from,home,230,0,-54,3);
    glow(dockLabel,155);
  }
  function swap({old,from,picked,start},target) {
    const end = target.getBoundingClientRect();
    transferring = false;
    if (!end.width) { pruneImages(); return; }
    run('swap',() => {
      if (reduced.matches) {
        play(target,{opacity:[.4,1]},120); glow(target,0); return;
      }
      returnToPool(old,from.width ? from : end);
      fly(picked,'in',start,end,260,230,65,2);
      play(target,{opacity:[0,0,1],offset:[0,.98,1]},490);
      glow(target,455);
    });
  }
  return {open,gather,capture,swap,stop,busy:() => !!active || transferring,flightFor:art => active?.flights.get(art)};
}

// Pointer capture covers the entire face. Preserve native touch scrolling
// until a stationary hold, then use non-passive touchmove through pointercancel.
function pocketDrag(dialog,grid,move,enabled) {
  let drag, suppressClick = false;
  function locate() {
    const d = drag, box = d.scroller.getBoundingClientRect();
    let to = -1, shortest = Infinity;
    if (d.x >= box.left && d.x <= box.right && d.y >= box.top && d.y <= box.bottom) {
      d.items.forEach((item,i) => {
        const r = item.getBoundingClientRect();
        const dx = Math.max(0,r.left-d.x,d.x-r.right), dy = Math.max(0,r.top-d.y,d.y-r.bottom);
        const distance = dx*dx+dy*dy;
        if (distance < shortest) { shortest = distance; to = i; }
      });
    }
    if (to === d.to) return;
    d.to = to;
    for (const item of d.items) item.classList.remove('before','after','future');
    if (to < 0 || to === d.from) return;
    d.items[to].classList.add(to < d.from ? 'before' : 'after');
    if (to === 0 || d.from === 0) d.items[to === 0 ? 0 : 1].classList.add('future');
  }
  function scroll() {
    const d = drag;
    if (!d?.ghost) return;
    const s = d.scroller, r = s.getBoundingClientRect();
    if (d.x >= r.left && d.x <= r.right && d.y >= r.top && d.y <= r.bottom) {
      const speed = Math.max(0,44-(r.bottom-d.y))-Math.max(0,44-(d.y-r.top));
      if (speed && s.scrollHeight > s.clientHeight) {
        s.scrollTop += speed*.26;
        locate();
      }
    }
    d.frame = requestAnimationFrame(scroll);
  }
  function lift(e) {
    const d = drag;
    d.x = e.clientX; d.y = e.clientY;
    if (!d.ghost) {
      d.ghost = d.node.querySelector('.tray-art').cloneNode(true);
      d.ghost.className = 'picture floating-card'; d.ghost.inert = true;
      d.ghost.style.width = d.box.width+'px';
      dialog.append(d.ghost); d.node.classList.add('vacated'); dialog.classList.add('dragging');
      d.frame = requestAnimationFrame(scroll);
    }
    d.ghost.style.left = d.x-d.x0+d.box.left+'px';
    d.ghost.style.top = d.y-d.y0+d.box.top+'px';
    locate();
  }
  function finish(e) {
    const d = drag;
    if (!d) return false;
    if (e && d.ghost) { d.x = e.clientX; d.y = e.clientY; locate(); }
    drag = null;
    suppressClick = !e || !!d.ghost;
    clearTimeout(d.timer);
    if (d.grip.hasPointerCapture(d.id)) d.grip.releasePointerCapture(d.id);
    if (!d.ghost) return true;
    cancelAnimationFrame(d.frame); d.ghost.remove();
    dialog.classList.remove('dragging');
    for (const item of d.items) item.classList.remove('vacated','before','after','future');
    if (e && d.to >= 0 && d.from !== d.to) move(d.from,d.to);
    return true;
  }
  dialog.addEventListener('click',e => {
    if (suppressClick && e.detail) {
      suppressClick = false; e.preventDefault(); e.stopImmediatePropagation();
    }
  },true);
  dialog.addEventListener('pointerdown',e => {
    if (!e.isPrimary) { finish(); return; }
    suppressClick = false;
    const grip = e.target.closest('.tray-art,.handle');
    if (!grip || e.button !== 0 || drag || !enabled() || grid.children.length < 2) return;
    const node = grip.closest('.tray'), box = node.querySelector('.tray-art').getBoundingClientRect();
    const hold = e.pointerType === 'touch' && !grip.classList.contains('handle');
    drag = {id:e.pointerId,grip,node,box,hold,x0:e.clientX,y0:e.clientY,from:Number(node.dataset.rank)-1,
      to:-1,items:Array.from(grid.children),scroller:grid.parentNode};
    if (hold) drag.timer = setTimeout(() => lift(e),350);
    else grip.setPointerCapture(e.pointerId);
  });
  dialog.addEventListener('pointermove',e => {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    const distance = Math.hypot(e.clientX-d.x0,e.clientY-d.y0);
    if (d.hold) {
      if (!d.ghost && distance >= 8) finish();
    } else if (d.ghost || distance >= 4) lift(e);
  });
  dialog.addEventListener('touchmove',e => {
    if (!drag?.hold || !drag.ghost) return;
    if (!e.cancelable || e.touches.length !== 1) return finish();
    e.preventDefault(); lift(e.touches[0]);
  },{passive:false});
  dialog.addEventListener('contextmenu',e => { if (drag?.hold) e.preventDefault(); });
  dialog.addEventListener('touchend',e => {
    if (!drag?.hold || !drag.ghost) return;
    e.preventDefault(); finish(e.changedTouches[0]);
  },{passive:false});
  dialog.addEventListener('touchcancel',() => { if (drag?.hold) finish(); });
  dialog.addEventListener('pointerup',e => {
    if (drag?.id === e.pointerId && !(drag.hold && drag.ghost)) finish(e);
  });
  for (const type of ['pointercancel','lostpointercapture']) dialog.addEventListener(type,e => {
    if (drag?.id === e.pointerId && !(drag.hold && drag.ghost)) finish();
  });
  const cancel = () => finish();
  window.addEventListener('blur',cancel);
  window.addEventListener('resize',cancel);
  return {cancel};
}
