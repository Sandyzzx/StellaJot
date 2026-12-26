import {useEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {api} from "../ipc/client";
import {copyText} from "../lib/clipboard";
import {errorText, readFileAsDataUrl} from "../lib/errors";

const paths = {
  scan:"M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3M8 9h8m-4 0v7m-2 0h4",
  check:"M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 12l3.5 3.5L17 9",
  checklist:"M3.5 5.5h3v3h-3zM3.5 10.5h3v3h-3zM3.5 15.5h3v3h-3zM10 7h10.5M10 12h10.5M10 17h10.5",
  close:"M5 5l14 14M19 5 5 19",
  pin:"M9 3h6l1 8 3 3H5l3-3zM12 14v7",
  pop:"M11 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6M14 3h7v7m0-7L10 14",
  bin:"M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  export:"M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4",
  draft:"M5 5v-2h10l5 5v13H5zM14 3v6h6M9 13h7M9 17h4",
  settings:"M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
};
export function Icon({name}:{name:keyof typeof paths}){
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>;
}

export function ScanDialog({close,insert}:{close:()=>void;insert:(value:string)=>void}){
  const [result,setResult]=useState("");
  const [preview,setPreview]=useState("");
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState("");
  const dialog=useRef<HTMLDialogElement>(null);
  const running=useRef(false);
  useEffect(()=>{
    const el=dialog.current;
    el?.showModal?.();
    // StrictMode replays effects. The synchronous lock starts a single picker.
    void scan("screen");
    return ()=>el?.close?.();
  },[]);
  async function scan(source?:File|"screen"){
    if(running.current || (!source && !preview))return;
    const file=source==="screen"?undefined:source;
    if(file && (!file.type.startsWith("image/") || file.size>64*1024*1024)){setStatus("请选择 64 MiB 以内的图片");return}
    running.current=true;
    setBusy(true);
    setStatus(source==="screen"?"拖动框选，Esc 取消":"正在本机提取…");
    try{
      const data=source==="screen"?await api.captureRegion():file?await readFileAsDataUrl(file):preview;
      if(!data || !dialog.current){setStatus("");return}
      setResult("");
      setStatus("正在本机提取…");
      setPreview(data);
      const text=await api.ocrScratch(data);
      setResult(text);setStatus(text?"":"没有找到文字，请换一张更清晰的图片");
    }catch(e){setStatus(errorText(e))}
    finally{running.current=false;setBusy(false)}
  }
  return createPortal(<dialog className="scan-dialog" ref={dialog} aria-label="离线提取文字" onCancel={close}
    onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();void scan(e.dataTransfer.files[0])}}
    onPaste={e=>{const file=e.clipboardData.files[0];if(file){e.preventDefault();e.stopPropagation();void scan(file)}}}>
    <header><Icon name="scan"/><strong>离线提取文字</strong><button className="icon" aria-label="关闭识别" onClick={close}><Icon name="close"/></button></header>
    <button className="btn primary scan-start" disabled={busy} onClick={()=>void scan("screen")}>
      <Icon name="scan"/>{preview?"重新截图":"截图识别"}
    </button>
    <label className="scan-drop">{preview?<img src={preview} alt="待识别图片"/>:<Icon name="scan"/>}
      <span>打开本地图片 · 也可粘贴或拖入</span>
      <input type="file" aria-label="选择图片" accept="image/png,image/jpeg,image/webp,image/bmp" disabled={busy} onChange={e=>{void scan(e.target.files?.[0]);e.target.value=""}}/>
    </label>
    <textarea rows={6} aria-label="识别文字" value={result} onChange={e=>setResult(e.target.value)} placeholder="提取后可在这里校对文字" readOnly={busy}/>
    <small role="status">{status||"仅在本机处理，不加入便签库"}</small>
    <footer>{preview&&!busy&&!result&&<button className="btn" onClick={()=>void scan()}>重试</button>}
      <button className="btn" disabled={!result} onClick={()=>void copyText(result).then(ok=>setStatus(ok?"已复制":"请选中文字后手动复制"))}>复制</button>
      <button className="btn primary" disabled={!result} onClick={()=>insert(result)}>插入输入框</button>
    </footer>
  </dialog>,document.body)
}

export function isTodayExport(raw:string){
  return /^(?:请)?(?:帮我)?(?:导出(?:一下)?(?:今天|今日)(?:的)?(?:全部)?(?:便签|日程)|(?:今天|今日)(?:的)?(?:便签|日程)导出)(?:(?:为|成)?\.?(?:md|markdown)(?:文件)?)?[。！!]?$/i.test(raw.replace(/\s/g,""));
}
export async function exportMessage(){
  const {path,count,skipped}=await api.exportToday();
  return '已导出 '+count+' 条'+(skipped?'，跳过 '+skipped+' 条仅本地记录':'')+' · '+path;
}
