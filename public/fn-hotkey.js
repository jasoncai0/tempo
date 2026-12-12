// Native events and DOM events share the server's choice of a single microphone owner.
export function bindFnHotkey(target,{toggle,press=toggle,available=()=>true,focus=()=>{},status=()=>{}}){
  let held=false,pressed=false,receiving=false,mode='browser',sequence=0
  const isFn=e=>e.key==='Fn'||e.code==='Fn'||e.code==='Globe'
  function capture(e){e.preventDefault();e.stopImmediatePropagation()}
  function finishPress() {
    if (!pressed) return
    pressed=false
    press('up',++sequence)
  }
  function down(e) {
    if (!isFn(e)) { finishPress();return }
    if (held) { capture(e);return }
    if (mode==='native' || !available() || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    capture(e)
    held=pressed=true
    press('down',++sequence)
  }
  function up(e) {
    if (!isFn(e) || !held) return
    capture(e)
    held=false
    finishPress()
  }
  function dispatch(phase) {
    if (phase==='down' && !receiving && available()) {receiving=true;toggle('down')}
    if (phase==='up' && receiving) {receiving=false;toggle('up')}
  }
  function reset() {
    held=false
    finishPress()
    dispatch('up')
  }
  target.addEventListener('keydown',down,true)
  target.addEventListener('keyup',up,true)
  target.addEventListener('blur',reset)
  target.addEventListener('focus',focus)
  return {
    update(next){if(mode!==next)reset();mode=next;status(next)},
    dispatch,reset,
    close(){reset();target.removeEventListener('keydown',down,true);target.removeEventListener('keyup',up,true);
      target.removeEventListener('blur',reset);target.removeEventListener('focus',focus)}
  }
}
