import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { BrowserQRCodeReader, IScannerControls } from '@zxing/browser'
import {
  Activity, BadgeCheck, Bell, ChevronRight, CircleAlert, CircleCheck, Clock3, Droplets, Gauge,
  History, ListChecks, LoaderCircle, LogOut, Pencil, Play, Plus, QrCode, RefreshCw, ScanLine,
  Settings2, ShieldCheck, Smartphone, Sparkles, Square, Star, Trash2, UserRoundCog, WalletCards, X
} from 'lucide-react'
import './styles.css'

type LoginState = 'missing'|'unknown'|'valid'|'expired'
type Account = { id:number; phone:string; name:string; hasAccessCode:boolean; pendingWater?:boolean; authUntil:number; enabled:boolean; autoTasks:boolean; autoDeduct:boolean; availableScore:number; walletBalance:number; todayGained:number; lastScoreSync:number|null; userLogin:boolean; appLogin:boolean; userLoginState:LoginState; appLoginState:LoginState }
type Device = { id:number; deviceId:string; officialName:string; alias:string; isDefault:number }
type TaskRun = { id:number; status:string; progress:number; gained:number; message:string; log:string[]; started_at:number; finished_at?:number }
type WaterResult = { amount?:number; score?:number; waterMl?:number; billId?:string; estimatedWater?:boolean; message?:string }
type WaterSession = { id:number; device_id:string; status:string; started_at:number; finished_at?:number|null; result:WaterResult&{uncertainStart?:boolean}; canStop?:boolean }
type Dashboard = { account:Account; devices:Device[]; usage:{today:{amount:number;water:number};month:{amount:number;water:number};year:{amount:number;water:number}}; running?:WaterSession; latestWater?:WaterSession|null; task:TaskRun|null; demo:boolean }
type LedgerItem = { id:number; kind:'water'|'score'; title:string; amount_yuan:number; score_change:number; water_ml:number|null; occurred_at:number; details:Record<string,unknown> }

async function api<T=any>(path:string, options:RequestInit={}) {
  const response = await fetch('/api'+path, { ...options, headers:{ 'Content-Type':'application/json', ...(options.headers||{}) } })
  const data = await response.json().catch(()=>({}))
  if (!response.ok) throw new Error(data.error || '请求失败，请稍后重试')
  return data as T
}
const money=(value:number)=>`¥${Number(value||0).toFixed(2)}`
const date=(value:number)=>new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(value)
const day=(value:number)=>new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'}).format(value)
const mask=(phone:string)=>phone.replace(/(\d{3})\d{4}(\d{4})/,'$1****$2')

function Toast({message,onClose}:{message:string,onClose:()=>void}){
  useEffect(()=>{const id=setTimeout(onClose,3500);return()=>clearTimeout(id)},[message,onClose])
  return <div className="toast"><CircleCheck size={18}/><span>{message}</span></div>
}

function Login({onLogin}:{onLogin:(account:Account)=>void}){
  const [phone,setPhone]=useState(''),[code,setCode]=useState(''),[error,setError]=useState(''),[loading,setLoading]=useState(false)
  const submit=async(e:React.FormEvent)=>{e.preventDefault();setLoading(true);setError('');try{const data=await api<{account:Account}>('/auth/login',{method:'POST',body:JSON.stringify({phone,code})});onLogin(data.account)}catch(e){setError((e as Error).message)}finally{setLoading(false)}}
  return <main className="login-page">
    <div className="login-brand"><div className="brand-mark"><Droplets/></div><div><h1>生活 798</h1><p>取水与积分自动化中心</p></div></div>
    <section className="login-card">
      <div className="eyebrow"><ShieldCheck size={16}/> 安全访问</div>
      <h2>手机号登录</h2><p className="muted">登录后台已授权的手机号，7 天内访问会自动续期。</p>
      <form onSubmit={submit}>
        <label>手机号<input inputMode="numeric" autoComplete="tel" value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))} placeholder="请输入手机号"/></label>
        <label>访问口令<input type="password" autoComplete="current-password" value={code} onChange={e=>setCode(e.target.value)} placeholder="请输入访问口令"/></label>
        {error&&<div className="inline-error"><CircleAlert size={16}/>{error}</div>}
        <button className="primary wide" disabled={loading}>{loading?<LoaderCircle className="spin"/>:<Smartphone/>}{loading?'正在登录':'登录'}</button>
      </form>
    </section>
    <p className="legal">仅限管理本人有权使用的账号和设备 · 非官方服务</p>
  </main>
}

function App(){
  const isAdminPath=()=>location.pathname.replace(/\/+$/,'')==='/life798'
  const [account,setAccount]=useState<Account|null>(null),[role,setRole]=useState<'user'|'admin'|null>(null),[checking,setChecking]=useState(true),[adminMode,setAdminMode]=useState(isAdminPath)
  useEffect(()=>{api<any>('/auth/me').then(x=>{setRole(x.role);if(x.account)setAccount(x.account)}).catch(()=>{}).finally(()=>setChecking(false))},[])
  useEffect(()=>{const fn=()=>setAdminMode(isAdminPath());addEventListener('popstate',fn);return()=>removeEventListener('popstate',fn)},[])
  if(checking)return <div className="splash"><div className="brand-mark"><Droplets/></div><LoaderCircle className="spin"/></div>
  if(adminMode)return <Admin authenticated={role==='admin'} onAuthenticated={()=>setRole('admin')} onBack={()=>{setRole(null);history.pushState({},'', '/');setAdminMode(false)}}/>
  if(!account)return <Login onLogin={a=>{setAccount(a);setRole('user')}}/>
  return <Portal initialAccount={account} onLogout={()=>{setAccount(null);setRole(null)}}/>
}

function Portal({initialAccount,onLogout}:{initialAccount:Account;onLogout:()=>void}){
  const [tab,setTab]=useState<'water'|'tasks'|'ledger'>('water'),[data,setData]=useState<Dashboard|null>(null),[toast,setToast]=useState(''),[busy,setBusy]=useState(false)
  const observedWaterId=useRef<number|null>(null),notifiedWaterIds=useRef(new Set<number>())
  const load=useCallback(async(silent=false)=>{if(!silent)setBusy(true);try{setData(await api('/dashboard'))}catch(e){if((e as Error).message.includes('登录'))onLogout();else setToast((e as Error).message)}finally{setBusy(false)}},[onLogout])
  const notifyWaterSettlement=useCallback((sessionId:number,result:WaterResult)=>{if(!sessionId||notifiedWaterIds.current.has(sessionId))return;const amount=Number(result.amount),waterMl=Number(result.waterMl),score=Number(result.score||0);if(!Number.isFinite(amount)||!Number.isFinite(waterMl))return;notifiedWaterIds.current.add(sessionId);const detail=`本次消费 ${money(amount)}，估算水量 ${waterMl}ml${score>0?`，积分抵扣 ${score}`:''}`;setToast(`接水完成：${money(amount)} · 约 ${waterMl}ml${score>0?` · 抵扣 ${score} 积分`:''}`);if('Notification'in window&&Notification.permission==='granted')new Notification('接水已结束',{body:detail})},[])
  const taskRunning=data?.task?.status==='running',runningDeviceId=data?.running?.device_id||'',settlementPending=data?.latestWater?.status==='settlement_pending'
  useEffect(()=>{void load();const id=setInterval(()=>void load(true),taskRunning||!!runningDeviceId||settlementPending?3000:15000);return()=>clearInterval(id)},[load,taskRunning,runningDeviceId,settlementPending])
  const runningId=data?.running?.id,latestWaterId=data?.latestWater?.id,latestWaterStatus=data?.latestWater?.status,latestWaterResult=data?.latestWater?.result
  useEffect(()=>{
    if(runningId){observedWaterId.current=runningId;return}
    const observed=observedWaterId.current
    if(!observed||latestWaterId!==observed)return
    if(latestWaterStatus==='finished'){notifyWaterSettlement(observed,latestWaterResult||{});observedWaterId.current=null}
    else if(latestWaterStatus==='failed'){setToast(latestWaterResult?.message||'取水启动未成功，请检查设备状态');observedWaterId.current=null}
  },[runningId,latestWaterId,latestWaterStatus,latestWaterResult?.amount,latestWaterResult?.waterMl,latestWaterResult?.score,latestWaterResult?.message,notifyWaterSettlement])
  const logout=async()=>{await api('/auth/logout',{method:'POST'}).catch(()=>{});onLogout()}
  const account=data?.account||initialAccount
  return <div className="app-shell">
    <aside className="side-nav">
      <div className="side-brand"><div className="brand-mark small"><Droplets/></div><b>生活 798</b></div>
      <nav>{([['water',Droplets,'取水'],['tasks',ListChecks,'积分任务'],['ledger',History,'账单与积分']] as const).map(([key,Icon,label])=><button key={key} className={tab===key?'active':''} onClick={()=>setTab(key)}><Icon/>{label}</button>)}</nav>
      <button className="side-account" onClick={logout}><span><b>{account.name}</b><small>{mask(account.phone)}</small></span><LogOut/></button>
    </aside>
    <main className="main-area">
      <header className="topbar"><div><p className="eyebrow">生活 798 · 控制台</p><h1>{tab==='water'?'取水中心':tab==='tasks'?'积分自动化':'账单与积分'}</h1></div><div className="top-actions"><button className="icon-button" aria-label="刷新" onClick={()=>load()}><RefreshCw className={busy?'spin':''}/></button><button className="user-chip" onClick={logout}><span>{account.name.slice(0,1)}</span><div><b>{account.name}</b><small>{mask(account.phone)}</small></div><LogOut/></button></div></header>
      {data&&tab==='water'&&<Water data={data} reload={load} notify={setToast} notifySettlement={notifyWaterSettlement}/>}
      {data&&tab==='tasks'&&<Tasks data={data} reload={load} notify={setToast}/>}
      {data&&tab==='ledger'&&<Ledger account={data.account} reloadDashboard={load} notify={setToast}/>}
    </main>
    <nav className="bottom-nav">{([['water',Droplets,'取水'],['tasks',ListChecks,'任务'],['ledger',History,'账单']] as const).map(([key,Icon,label])=><button key={key} className={tab===key?'active':''} onClick={()=>setTab(key)}><Icon/><span>{label}</span>{key==='tasks'&&data?.task?.status==='running'&&<i/>}</button>)}</nav>
    {toast&&<Toast message={toast} onClose={()=>setToast('')}/>}
  </div>
}

function StatusPill({ok,label}:{ok:boolean;label:string}){return <span className={'status-pill '+(ok?'ok':'bad')}>{ok?<BadgeCheck/>:<CircleAlert/>}{label}</span>}
function LoginStatusPill({state,label,compact=false}:{state:LoginState;label:string;compact?:boolean}){
  const valid=state==='valid',expired=state==='expired',text=valid?'有效':expired?'已过期':'待验证'
  return <span className={'status-pill '+(valid?'ok':expired?'bad':'warn')}>{valid?<BadgeCheck/>:<CircleAlert/>}{label}{compact?'': '登录'}{text}</span>
}

function Water({data,reload,notify,notifySettlement}:{data:Dashboard;reload:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void;notifySettlement:(sessionId:number,result:WaterResult)=>void}){
  const [adding,setAdding]=useState(false),[active,setActive]=useState<string|null>(data.running?.device_id||null),[action,setAction]=useState(false)
  useEffect(()=>setActive(data.running?.device_id||null),[data.running?.device_id])
  const control=async(deviceId:string,stop=false)=>{setAction(true);try{const response=await api<any>(`/water/${stop?'stop':'start'}`,{method:'POST',body:JSON.stringify({deviceId})});if(stop){const settlement=response.result,pending=!!response.pendingSettlement||!!settlement?.pendingSettlement,hasResult=!pending&&settlement&&settlement.amount!==null&&settlement.amount!==undefined&&settlement.waterMl!==null&&settlement.waterMl!==undefined&&Number.isFinite(Number(settlement.amount))&&Number.isFinite(Number(settlement.waterMl));if(hasResult)notifySettlement(data.running?.id||response.sessionId,settlement);else notify(response.message||'设备已停止，账单正在后台核验');}else{notify(response.message||'设备已启动');if('Notification'in window&&Notification.permission==='default')void Notification.requestPermission()}setActive(stop?null:deviceId);await reload(true)}catch(e){notify((e as Error).message)}finally{setAction(false)}}
  const patch=async(id:string,payload:object)=>{try{await api('/devices/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify(payload)});notify('设备设置已保存');await reload(true)}catch(e){notify((e as Error).message)}}
  const remove=async(id:string)=>{if(active===id){notify('运行中的设备不能移除，请先停止取水');return}if(!confirm('确定移除这台设备吗？'))return;try{await api('/devices/'+encodeURIComponent(id),{method:'DELETE'});notify('设备已移除');await reload(true)}catch(e){notify((e as Error).message)}}
  const sync=async()=>{try{const x=await api<any>('/devices/sync',{method:'POST'});notify(`已更新 ${x.count} 台已添加设备的名称`);await reload(true)}catch(e){notify((e as Error).message)}}
  const setAutoDeduct=async(enabled:boolean)=>{try{await api('/account/preferences',{method:'PATCH',body:JSON.stringify({autoDeduct:enabled})});notify(`积分自动抵扣已${enabled?'开启':'关闭'}`);await reload(true)}catch(e){notify((e as Error).message)}}
  return <div className="page-grid">
    {data.demo&&<div className="demo-banner"><Sparkles/>当前为演示模式。配置真实上游参数后将自动切换到正式接口。</div>}
    <section className="hero-card">
      <div><span className="eyebrow">当前账号</span><h2>{data.account.name}</h2><p>{data.account.phone} · 授权至 {day(data.account.authUntil)}</p></div>
      <div className="hero-status"><LoginStatusPill state={data.account.appLoginState} label="用水"/><LoginStatusPill state={data.account.userLoginState} label="积分"/><StatusPill ok={data.account.autoDeduct} label={'积分抵扣'+(data.account.autoDeduct?'已开启':'已关闭')}/></div>
    </section>
    <div className="metrics three"><Metric icon={Gauge} label="今日消费" value={money(data.usage.today.amount)} sub={`约 ${data.usage.today.water||0} ml`}/><Metric icon={WalletCards} label="可用积分" value={String(data.account.availableScore)} sub={`约 ${money(data.account.availableScore/1000)}`}/><Metric icon={Sparkles} label="今日获得" value={`+${data.account.todayGained}`} sub="已核验积分变化"/></div>
    <section className="card span-2">
      <div className="section-head"><div><span className="eyebrow">设备控制</span><h2>取水设备</h2></div><div className="row"><label className="compact-switch" title="启动设备前同步到服务端"><input type="checkbox" checked={data.account.autoDeduct} onChange={e=>setAutoDeduct(e.target.checked)}/><span>积分自动抵扣</span></label><button className="ghost small-button" onClick={sync}><RefreshCw/>同步名称</button><button className="primary small-button" onClick={()=>setAdding(true)}><Plus/>添加设备</button></div></div>
      {!data.devices.length?<Empty icon={Droplets} title="还没有设备" text="扫描设备二维码或手动输入编号后即可取水。"/>:<div className="device-list">{data.devices.map(device=>{
        const name=device.alias||device.officialName||`设备 ${device.deviceId.slice(-6)}`,running=active===device.deviceId
        const waterStatus=running?(data.running?.status||(action?'starting':'running')):''
        const statusLabel=waterStatus==='starting'?'启动中':waterStatus==='running'?'运行中':waterStatus==='stopping'?'停止中':waterStatus==='reconciling'?'状态核验中':waterStatus==='settlement_pending'?'账单核验中':'处理中'
        const canStop=waterStatus==='running'||!!data.running?.canStop
        return <article className={'device-row '+(running?'running':'')} key={device.deviceId}>
          <div className="device-icon"><Droplets/></div><div className="device-info"><div><h3>{name}</h3>{device.isDefault?<span className="mini-tag"><Star/>默认</span>:null}{running?<span className="mini-tag live"><i/>{statusLabel}</span>:null}</div><p>{device.deviceId}</p></div>
          <div className="device-actions">{running?<button className="danger" disabled={action||!canStop} onClick={()=>control(device.deviceId,true)}>{canStop?<Square/>:<LoaderCircle className="spin"/>}{canStop?'停止':statusLabel}</button>:<button className="primary" disabled={action||!!active} onClick={()=>control(device.deviceId)}><Play/>开始取水</button>}<button className="icon-button" title="设为默认" onClick={()=>patch(device.deviceId,{isDefault:true})}><Star/></button><button className="icon-button" title="设置别名" onClick={()=>{const alias=prompt('输入设备别名',device.alias||device.officialName);if(alias!==null)void patch(device.deviceId,{alias})}}><Pencil/></button><button className="icon-button danger-text" disabled={running} title={running?'请先等待当前取水流程结束':'移除'} onClick={()=>remove(device.deviceId)}><Trash2/></button></div>
        </article>})}</div>}
      <p className="helper"><CircleAlert/>启动后由服务端登记。结束时会通知本次消费和估算水量；积分充足时优先抵扣，否则按上游免密支付配置结算。</p>
    </section>
    <section className="card stats-card"><div className="section-head"><div><span className="eyebrow">本地优先统计</span><h2>消费概览</h2></div></div><div className="period-list"><Period label="今日" amount={data.usage.today.amount} water={data.usage.today.water}/><Period label="本月" amount={data.usage.month.amount} water={data.usage.month.water}/><Period label="本年" amount={data.usage.year.amount} water={data.usage.year.water}/></div><p className="helper">以本服务已同步和确认的接水记录为准。</p></section>
    {adding&&<AddDevice onClose={()=>setAdding(false)} onSaved={async()=>{setAdding(false);notify('设备已保存到当前账号');await reload(true)}}/>}
  </div>
}

function Metric({icon:Icon,label,value,sub}:{icon:any;label:string;value:string;sub:string}){return <div className="metric"><div className="metric-icon"><Icon/></div><div><span>{label}</span><strong>{value}</strong><small>{sub}</small></div></div>}
function Period({label,amount,water}:{label:string;amount:number;water:number}){return <div><span>{label}</span><strong>{money(amount)}</strong><small>约 {water||0} ml</small></div>}
function Empty({icon:Icon,title,text}:{icon:any;title:string;text:string}){return <div className="empty"><div><Icon/></div><h3>{title}</h3><p>{text}</p></div>}

function AddDevice({onClose,onSaved}:{onClose:()=>void;onSaved:()=>void}){
  const [raw,setRaw]=useState(''),[alias,setAlias]=useState(''),[scanning,setScanning]=useState(false),[error,setError]=useState(''),video=useRef<HTMLVideoElement>(null),reader=useRef<BrowserQRCodeReader|null>(null),controls=useRef<IScannerControls|null>(null),startTimer=useRef<number|null>(null),scanRun=useRef(0),mounted=useRef(true)
  const stopCamera=useCallback((updateState=true)=>{
    scanRun.current+=1
    if(startTimer.current!==null){window.clearTimeout(startTimer.current);startTimer.current=null}
    try{controls.current?.stop()}catch{/* The browser may already have ended the stream. */}
    controls.current=null
    reader.current=null
    const element=video.current,stream=element?.srcObject as MediaStream|null|undefined
    stream?.getTracks().forEach(track=>track.stop())
    if(element){element.pause();element.srcObject=null;element.removeAttribute('src')}
    if(updateState&&mounted.current)setScanning(false)
  },[])
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;stopCamera(false)}},[stopCamera])
  const close=()=>{stopCamera();onClose()}
  const startCamera=()=>{
    stopCamera()
    setError('');setScanning(true)
    const run=++scanRun.current
    startTimer.current=window.setTimeout(async()=>{
      startTimer.current=null
      const element=video.current
      if(!mounted.current||run!==scanRun.current)return
      if(!element){setError('相机预览初始化失败，请使用相册识别');setScanning(false);return}
      try{
        const {BrowserQRCodeReader}=await import('@zxing/browser')
        if(!mounted.current||run!==scanRun.current)return
        const nextReader=new BrowserQRCodeReader();reader.current=nextReader
        const nextControls=await nextReader.decodeFromVideoDevice(undefined,element,result=>{
          if(result&&mounted.current&&run===scanRun.current){setRaw(result.getText());stopCamera()}
        })
        if(!mounted.current||run!==scanRun.current){nextControls.stop();(element.srcObject as MediaStream|null)?.getTracks().forEach(track=>track.stop());return}
        controls.current=nextControls
      }catch{
        if(mounted.current&&run===scanRun.current){setError('无法打开相机，请检查浏览器权限或使用相册');stopCamera()}
      }
    },50)
  }
  const file=async(e:React.ChangeEvent<HTMLInputElement>)=>{const selected=e.target.files?.[0];if(!selected)return;stopCamera();const url=URL.createObjectURL(selected);try{const {BrowserQRCodeReader}=await import('@zxing/browser');const result=await new BrowserQRCodeReader().decodeFromImageUrl(url);setRaw(result.getText())}catch{setError('图片中没有识别到二维码')}finally{URL.revokeObjectURL(url)}}
  const save=async()=>{setError('');try{await api('/devices',{method:'POST',body:JSON.stringify({raw,alias})});onSaved()}catch(e){setError((e as Error).message)}}
  return <div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&close()}><section className="modal"><button className="modal-close" aria-label="关闭添加设备" onClick={close}><X/></button><span className="eyebrow">绑定设备</span><h2>添加取水设备</h2><p className="muted">扫描机身二维码，或直接输入设备编号。</p>
    {scanning&&<div className="camera"><video ref={video} muted playsInline autoPlay/><div className="scan-frame"/></div>}
    <div className="scan-buttons"><button className="ghost" onClick={scanning?()=>stopCamera():startCamera}>{scanning?<X/>:<ScanLine/>}{scanning?'停止扫码':'打开相机扫码'}</button><label className="ghost file-button"><QrCode/>从相册识别<input type="file" accept="image/*" capture="environment" onChange={file}/></label></div>
    <label>设备编号 / 二维码内容<input value={raw} onChange={e=>setRaw(e.target.value)} placeholder="例如：460088696945"/></label><label>备注（可选）<input value={alias} onChange={e=>setAlias(e.target.value)} placeholder="例如：宿舍楼下"/></label>{error&&<div className="inline-error"><CircleAlert/>{error}</div>}<button className="primary wide" onClick={save} disabled={!raw.trim()}><Plus/>保存设备</button>
  </section></div>
}

function Tasks({data,reload,notify}:{data:Dashboard;reload:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void}){
  const [runs,setRuns]=useState<TaskRun[]>([]),[running,setRunning]=useState(data.task?.status==='running'),[open,setOpen]=useState<number|null>(data.task?.status==='running'?data.task.id:null),wasRunning=useRef(data.task?.status==='running')
  const load=useCallback(async()=>{const x=await api<any>('/tasks');if(wasRunning.current&&!x.active){const latest=x.items?.[0];notify(latest?.status==='success'?`积分任务完成，已核验 +${latest.gained} 分`:`积分任务结束：${latest?.message||'请查看运行记录'}`);if('Notification'in window&&Notification.permission==='granted')new Notification('积分任务已结束',{body:latest?.status==='success'?`已核验增加 ${latest.gained} 积分`:latest?.message||'请查看运行记录'})}wasRunning.current=x.active;setRuns(x.items);setRunning(x.active)},[notify])
  useEffect(()=>{load();const id=setInterval(load,running?2000:12000);return()=>clearInterval(id)},[load,running])
  const run=async()=>{setRunning(true);wasRunning.current=true;if('Notification'in window&&Notification.permission==='default')void Notification.requestPermission();notify('积分任务已提交，正在后台执行');api('/tasks/run',{method:'POST'}).then(()=>{void load();void reload(true)}).catch(e=>{wasRunning.current=false;notify((e as Error).message);setRunning(false)})}
  const latest=runs[0]||data.task
  const dualLoginValid=data.account.userLoginState==='valid'&&data.account.appLoginState==='valid'
  return <div className="page-grid tasks-page">
    <section className="task-hero span-all"><div className="task-orb"><Sparkles/></div><div><span className="eyebrow">全自动积分中心</span><h2>每天自动签到，积分任务自动完成</h2><p>账号之间受控并行执行，单账号内串行限速；每一步都有运行记录，并核验最终积分变化。</p></div><button className="primary large" disabled={running||!data.account.autoTasks} onClick={run}>{running?<LoaderCircle className="spin"/>:<Play/>}{running?'正在运行':'立即运行全部任务'}</button></section>
    <div className="metrics three span-all"><Metric icon={Sparkles} label="可用积分" value={String(data.account.availableScore)} sub={`约 ${money(data.account.availableScore/1000)}`}/><Metric icon={BadgeCheck} label="今日已获得" value={`+${data.account.todayGained}`} sub="服务端核验结果"/><Metric icon={Clock3} label="自动执行" value={data.account.autoTasks?'每日 09:15':'已暂停'} sub="Asia/Shanghai"/></div>
    {latest&&latest.status==='running'&&<section className="card live-run span-all"><div className="section-head"><div><span className="eyebrow live-label"><i/>实时进度</span><h2>{latest.message||'正在执行积分任务'}</h2></div><b>{latest.progress}%</b></div><div className="progress"><i style={{width:`${latest.progress}%`}}/></div><p>任务在服务器后台继续运行，关闭网页不会中断。</p></section>}
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">账号任务能力</span><h2>任务列表</h2></div><StatusPill ok={dualLoginValid} label={dualLoginValid?'双端登录有效':'部分任务受限'}/></div>
      <div className="mission-grid"><Mission icon={BadgeCheck} title="每日签到" text="优先检查当日状态，未签到时自动领取" enabled/><Mission icon={Activity} title="积分任务" text="读取服务端当日限额，逐项串行执行" enabled/><Mission icon={RefreshCw} title="到账核验" text="执行前后对比积分，记录真实变化" enabled/><Mission icon={ShieldCheck} title="双端任务" text="积分端与用水端合并去重" enabled={dualLoginValid}/></div>
      <p className="risk"><CircleAlert/>自动任务可能受平台频率限制或风控；系统不会绕过验证，异常时会停止并保留日志。</p>
    </section>
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">最近执行</span><h2>运行记录</h2></div><button className="icon-button" onClick={load}><RefreshCw/></button></div>{!runs.length?<Empty icon={History} title="暂无运行记录" text="首次自动或手动运行后，进度和核验结果会显示在这里。"/>:<div className="run-list">{runs.map(run=><article key={run.id} className="run-item"><button onClick={()=>setOpen(open===run.id?null:run.id)}><span className={'run-state '+run.status}>{run.status==='success'?<CircleCheck/>:run.status==='running'?<LoaderCircle className="spin"/>:<CircleAlert/>}</span><span><b>{run.message}</b><small>{date(run.started_at)} · {run.status==='running'?`${run.progress}%`:run.status==='success'?`已核验 +${run.gained} 积分`:run.status==='pending'?'积分核验待确认':'执行失败'}</small></span><ChevronRight className={open===run.id?'rotate':''}/></button>{open===run.id&&<div className="run-log">{run.log?.map((line,i)=><p key={i}>{line}</p>)}</div>}</article>)}</div>}</section>
  </div>
}
function Mission({icon:Icon,title,text,enabled}:{icon:any;title:string;text:string;enabled:boolean}){return <div className={'mission '+(!enabled?'disabled':'')}><div><Icon/></div><span><b>{title}</b><small>{text}</small></span><em>{enabled?'已启用':'需双端登录'}</em></div>}

function Ledger({account,reloadDashboard,notify}:{account:Account;reloadDashboard:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void}){
  const [type,setType]=useState<'all'|'water'|'score'>('all'),[items,setItems]=useState<LedgerItem[]>([]),[page,setPage]=useState(0),[more,setMore]=useState(false),[loading,setLoading]=useState(false),[syncing,setSyncing]=useState(false),initialSync=useRef(false),syncInFlight=useRef(false)
  const load=useCallback(async(next=0,append=false)=>{setLoading(true);try{const data=await api<any>(`/ledger?page=${next}${type==='all'?'':`&type=${type}`}`);setItems(old=>append?[...old,...data.items]:data.items);setPage(next);setMore(data.hasMore)}catch(e){notify(`本地记录读取失败：${(e as Error).message}`)}finally{setLoading(false)}},[type,notify])
  const sync=useCallback(async(manual=false)=>{if(syncInFlight.current)return;syncInFlight.current=true;setSyncing(true);try{const result=await api<any>('/account/sync',{method:'POST'});await load();await reloadDashboard(true);if(manual)notify(result.message||'账单与积分已同步')}catch(e){notify(`同步失败，已保留本地记录：${(e as Error).message}`)}finally{syncInFlight.current=false;setSyncing(false)}},[load,notify,reloadDashboard])
  useEffect(()=>{let cancelled=false;void(async()=>{await load();if(cancelled||initialSync.current)return;initialSync.current=true;await sync(false)})();return()=>{cancelled=true}},[load,sync])
  return <div className="page-grid ledger-page"><section className="balance-card span-all"><div><span className="eyebrow">积分与余额</span><h2>{account.availableScore.toLocaleString()} <small>积分</small></h2><p>约 {money(account.availableScore/1000)} · 钱包 {money(account.walletBalance)}</p></div><div className="score-ring"><Sparkles/><b>¥{(account.availableScore/1000+account.walletBalance).toFixed(2)}</b><span>综合可用</span></div></section>
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">明细记录</span><h2>账单与积分</h2></div><div className="ledger-actions"><button className="ghost small-button" disabled={syncing} onClick={()=>void sync(true)}><RefreshCw className={syncing?'spin':''}/>{syncing?'同步中':'同步账单'}</button><div className="segmented">{(['all','water','score'] as const).map(key=><button key={key} className={type===key?'active':''} onClick={()=>setType(key)}>{key==='all'?'全部':key==='water'?'接水账单':'积分明细'}</button>)}</div></div></div>
      {!items.length&&!loading?<Empty icon={History} title="暂无记录" text="接水消费和积分变化会在此按时间展示。"/>:<div className="ledger-list">{items.map(item=><article key={item.id}><div className={'ledger-icon '+item.kind}>{item.kind==='water'?<Droplets/>:<Sparkles/>}</div><div><b>{item.title}</b><small>{date(item.occurred_at)}{item.water_ml?` · 约 ${item.water_ml}ml`:''}</small></div><strong className={item.score_change>0?'income':''}>{item.kind==='water'?money(item.amount_yuan):`${item.score_change>0?'+':''}${item.score_change} 积分`}</strong></article>)}</div>}
      {more&&<button className="ghost wide" disabled={loading} onClick={()=>load(page+1,true)}>{loading?<LoaderCircle className="spin"/>:<Plus/>}加载更多</button>}
    </section></div>
}

function Admin({authenticated,onAuthenticated,onBack}:{authenticated:boolean;onAuthenticated:()=>void;onBack:()=>void}){
  const [ready,setReady]=useState(authenticated),[username,setUsername]=useState(''),[password,setPassword]=useState(''),[error,setError]=useState(''),[accounts,setAccounts]=useState<Account[]>([]),[editing,setEditing]=useState<Account|null>(null),[sms,setSms]=useState(false),[toast,setToast]=useState('')
  const load=useCallback(async()=>{const x=await api<any>('/admin/accounts');setAccounts(x.items)},[])
  useEffect(()=>{if(ready)void load()},[ready,load])
  const login=async(e:React.FormEvent)=>{e.preventDefault();setError('');try{await api('/auth/admin',{method:'POST',body:JSON.stringify({username,password})});setReady(true);onAuthenticated()}catch(e){setError((e as Error).message)}}
  const exit=async()=>{await api('/auth/logout',{method:'POST'}).catch(()=>{});setReady(false);onBack()}
  if(!ready)return <main className="login-page"><button className="back-link" onClick={onBack}>← 返回用户端</button><section className="login-card admin-login"><div className="eyebrow"><UserRoundCog/> 管理后台</div><h2>管理员登录</h2><p className="muted">连续 5 次失败将进入安全冷却，请使用独立强密码。</p><form onSubmit={login}><label>管理员账号<input value={username} onChange={e=>setUsername(e.target.value)} autoComplete="username" autoFocus/></label><label>管理员密码<input type="password" value={password} onChange={e=>setPassword(e.target.value)} autoComplete="current-password"/></label>{error&&<div className="inline-error"><CircleAlert size={16}/>{error}</div>}<button className="primary wide" disabled={!username||!password}><ShieldCheck/>进入后台</button></form></section></main>
  const save=async(data:any)=>{try{if(editing)await api('/admin/accounts/'+editing.id,{method:'PATCH',body:JSON.stringify(data)});else await api('/admin/accounts',{method:'POST',body:JSON.stringify(data)});setEditing(null);setToast('账号设置已保存');await load()}catch(e){setToast((e as Error).message)}}
  const remove=async(id:number)=>{if(!confirm('删除账号后设备、账单和任务记录都会删除，确定继续？'))return;await api('/admin/accounts/'+id,{method:'DELETE'});await load()}
  const run=async(id:number)=>{setToast('已提交任务，后台将按并发上限执行');api('/admin/accounts/'+id+'/tasks',{method:'POST'}).then(()=>{setToast('该账号已进入后台执行');void load()}).catch(e=>setToast((e as Error).message))}
  const releaseWater=async(id:number)=>{if(!confirm('仅当实体设备已经停止时才能释放。未匹配账单将保留为人工核对，确定继续？'))return;try{const x=await api<any>('/admin/accounts/'+id+'/water/release',{method:'POST'});setToast(x.message);await load()}catch(e){setToast((e as Error).message)}}
  return <div className="admin-shell"><header className="admin-top"><div className="side-brand"><div className="brand-mark small"><Droplets/></div><div><b>生活 798</b><small>管理控制台</small></div></div><button className="ghost" onClick={exit}><LogOut/>退出后台</button></header><main className="admin-main"><div className="admin-title"><div><span className="eyebrow">多账号自动化</span><h1>账号与授权</h1><p>集中管理登录状态、授权周期和定时积分任务。</p></div><div className="row"><button className="ghost" onClick={()=>setSms(true)}><Smartphone/>短信验证账号</button><button className="primary" onClick={()=>setEditing({} as Account)}><Plus/>添加账号</button></div></div>
    <div className="admin-summary"><Metric icon={UserRoundCog} label="账号总数" value={String(accounts.length)} sub={`${accounts.filter(x=>x.enabled).length} 个已启用`}/><Metric icon={ShieldCheck} label="双端有效" value={String(accounts.filter(x=>x.userLoginState==='valid'&&x.appLoginState==='valid').length)} sub="可运行完整任务"/><Metric icon={Activity} label="自动任务" value={String(accounts.filter(x=>x.autoTasks).length)} sub="每天 09:15 执行"/></div>
    <section className="card admin-table-card"><div className="section-head"><div><span className="eyebrow">账号池</span><h2>所有账号</h2></div><button className="icon-button" onClick={load}><RefreshCw/></button></div><div className="admin-table"><div className="table-head"><span>账号</span><span>登录状态</span><span>授权</span><span>积分</span><span>自动任务</span><span>操作</span></div>{accounts.map(a=><article key={a.id}><span><b>{a.name}</b><small>{a.phone}</small><small className={a.hasAccessCode?'':'danger-text'}>{a.hasAccessCode?'访问口令已设置':'未设置访问口令'}</small>{a.pendingWater&&<small className="danger-text">账单待核验</small>}</span><span className="login-pills"><LoginStatusPill state={a.appLoginState} label="用水" compact/><LoginStatusPill state={a.userLoginState} label="积分" compact/></span><span><b>{a.authUntil>Date.now()?'有效':'已到期'}</b><small>{day(a.authUntil)}</small></span><span><b>{a.availableScore}</b><small>约 {money(a.availableScore/1000)}</small></span><span><b>{a.autoTasks?'每日执行':'已暂停'}</b><small>{a.enabled?'账号启用':'账号禁用'}</small></span><span className="row actions"><button className="icon-button" title="立即运行" onClick={()=>run(a.id)}><Play/></button>{a.pendingWater&&<button className="icon-button danger-text" title="确认设备已停止并释放待核验作业" onClick={()=>releaseWater(a.id)}><CircleAlert/></button>}<button className="icon-button" title="编辑" onClick={()=>setEditing(a)}><Pencil/></button><button className="icon-button danger-text" title="删除" onClick={()=>remove(a.id)}><Trash2/></button></span></article>)}</div></section>
  </main>{editing&&<AccountEditor account={editing.id?editing:null} onClose={()=>setEditing(null)} onSave={save}/>} {sms&&<SmsWizard onClose={()=>setSms(false)} onDone={async()=>{setSms(false);setToast('双端短信验证完成');await load()}}/>}{toast&&<Toast message={toast} onClose={()=>setToast('')}/>}</div>
}

function AccountEditor({account,onClose,onSave}:{account:Account|null;onClose:()=>void;onSave:(v:any)=>void}){
  const [phone,setPhone]=useState(account?.phone||''),[name,setName]=useState(account?.name||''),[accessCode,setAccessCode]=useState(''),[days,setDays]=useState(account?'':'30'),[enabled,setEnabled]=useState(account?.enabled??true),[autoTasks,setAutoTasks]=useState(account?.autoTasks??true)
  const strongAccessCode=!accessCode||accessCode.length>=12&&accessCode.length<=128&&/[a-z]/.test(accessCode)&&/[A-Z]/.test(accessCode)&&/\d/.test(accessCode)&&/[^A-Za-z0-9]/.test(accessCode)
  const daysNumber=days===''?null:Number(days),daysValid=daysNumber===null?!!account:Number.isInteger(daysNumber)&&daysNumber>=1&&daysNumber<=3650
  const save=()=>{const payload:any={phone,name,enabled,autoTasks};if(daysNumber!==null)payload.days=daysNumber;if(accessCode)payload.accessCode=accessCode;onSave(payload)}
  const disabled=(!account&&phone.length!==11)||((!account||!account.hasAccessCode)&&!accessCode)||!strongAccessCode||!daysValid
  return <div className="modal-backdrop"><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">账号设置</span><h2>{account?'编辑账号':'添加账号'}</h2>{!account&&<label>手机号<input value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))}/></label>}<label>显示名称<input value={name} onChange={e=>setName(e.target.value)} placeholder="例如：宿舍 1 号"/></label><label>{account?'更新访问口令（留空不变）':'访问口令'}<input type="password" autoComplete="new-password" value={accessCode} onChange={e=>setAccessCode(e.target.value)} placeholder="至少 12 位，含大小写字母、数字和符号"/><small className={'field-hint '+(accessCode&&!strongAccessCode?'bad':'')}>这是该手机号登录用户端的独立口令；不要与管理员密码相同。</small></label><label>{account?'续期天数（留空不变）':'授权天数'}<input type="number" min="1" max="3650" value={days} onChange={e=>setDays(e.target.value)} placeholder={account?'不修改当前到期时间':'30'}/></label><label className="switch-row"><span><b>启用账号</b><small>允许登录用户端</small></span><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/></label><label className="switch-row"><span><b>自动积分任务</b><small>加入每日后台调度</small></span><input type="checkbox" checked={autoTasks} onChange={e=>setAutoTasks(e.target.checked)}/></label><button className="primary wide" disabled={disabled} onClick={save}><CircleCheck/>保存设置</button></section></div>
}

function SmsWizard({onClose,onDone}:{onClose:()=>void;onDone:()=>void}){
  const [step,setStep]=useState(1),[platform,setPlatform]=useState<'main'|'app'>('main'),[phone,setPhone]=useState(''),[graph,setGraph]=useState(''),[sms,setSms]=useState(''),[accessCode,setAccessCode]=useState(''),[challengeId,setChallengeId]=useState(''),[days,setDays]=useState(''),[captcha,setCaptcha]=useState<{key:string;image:string}|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const refresh=async()=>{setCaptcha(await api('/admin/captcha'))};useEffect(()=>{void refresh()},[])
  const send=async()=>{setBusy(true);setError('');try{const response=await api<any>('/admin/sms',{method:'POST',body:JSON.stringify({phone,graphCode:graph,key:captcha?.key,platform})});setChallengeId(response.challengeId||'');setStep(2)}catch(e){setError((e as Error).message);void refresh()}finally{setBusy(false)}}
  const strongAccessCode=!accessCode||accessCode.length>=12&&accessCode.length<=128&&/[a-z]/.test(accessCode)&&/[A-Z]/.test(accessCode)&&/\d/.test(accessCode)&&/[^A-Za-z0-9]/.test(accessCode)
  const daysNumber=days===''?null:Number(days),daysValid=daysNumber===null||Number.isInteger(daysNumber)&&daysNumber>=1&&daysNumber<=3650
  const verify=async()=>{setBusy(true);setError('');try{await api('/admin/verify',{method:'POST',body:JSON.stringify({phone,smsCode:sms,platform,challengeId,...(daysNumber!==null?{days:daysNumber}:{}),...(accessCode?{accessCode}:{})})});onDone()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  return <div className="modal-backdrop"><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">对应端重新验证</span><h2>{step===1?'发送短信验证码':'验证并保存账号'}</h2><p className="muted">积分端与用水端需分别验证；本次更新不会覆盖另一个端的登录信息。</p>{step===1?<><div className="segmented platform-select"><button className={platform==='main'?'active':''} onClick={()=>setPlatform('main')}>积分端</button><button className={platform==='app'?'active':''} onClick={()=>setPlatform('app')}>用水端</button></div><label>手机号<input value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))}/></label><label>图形验证码<div className="captcha-row"><input value={graph} onChange={e=>setGraph(e.target.value)}/>{captcha&&<button onClick={refresh}><img src={captcha.image}/></button>}</div></label><button className="primary wide" disabled={busy||phone.length!==11||!graph} onClick={send}>{busy?<LoaderCircle className="spin"/>:<Bell/>}发送{platform==='main'?'积分端':'用水端'}短信</button></>:<><label>短信验证码<input inputMode="numeric" value={sms} onChange={e=>setSms(e.target.value.replace(/\D/g,''))}/></label><label>账号访问口令（已有账号可留空）<input type="password" autoComplete="new-password" value={accessCode} onChange={e=>setAccessCode(e.target.value)} placeholder="首次添加必填，至少 12 位强口令"/><small className={'field-hint '+(accessCode&&!strongAccessCode?'bad':'')}>设置后，该手机号使用自己的口令登录用户端。</small></label><label>续期天数（可选）<input type="number" min="1" max="3650" value={days} onChange={e=>setDays(e.target.value)} placeholder="已有账号留空不变；新账号留空为 30 天"/></label><button className="primary wide" disabled={busy||sms.length<4||!challengeId||!strongAccessCode||!daysValid} onClick={verify}>{busy?<LoaderCircle className="spin"/>:<BadgeCheck/>}完成{platform==='main'?'积分端':'用水端'}验证</button></>}{error&&<div className="inline-error"><CircleAlert/>{error}</div>}</section></div>
}

if('serviceWorker'in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}))
createRoot(document.getElementById('root')!).render(<React.StrictMode><App/></React.StrictMode>)
