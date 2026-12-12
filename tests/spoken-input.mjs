// Supply repeatable spoken input through a real browser audio track.
export async function installSpokenInput(page){
  await page.addInitScript(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{
      const ctx=new AudioContext()
      await ctx.resume()
      const virtual=ctx.createMediaStreamDestination()
      window.playUserClip=async base64=>{
        const raw=Uint8Array.from(atob(base64),c=>c.charCodeAt(0))
        const pcm=new DataView(raw.buffer)
        const buf=ctx.createBuffer(1,raw.length/2,24000)
        const channel=buf.getChannelData(0)
        for(let i=0;i<channel.length;i++)channel[i]=pcm.getInt16(i*2,true)/32768
        const source=ctx.createBufferSource()
        source.buffer=buf;source.connect(virtual)
        await new Promise(done=>{source.onended=done;source.start()})
        source.disconnect()
      }
      return virtual.stream
    }
  })
}
