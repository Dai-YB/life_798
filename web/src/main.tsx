import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserQRCodeReader } from '@zxing/browser'
import {
  Activity, BadgeCheck, Bell, ChevronRight, CircleAlert, CircleCheck, Clock3, Droplets, Gauge,
  History, ListChecks, LoaderCircle, LogOut, Pencil, Play, Plus, QrCode, RefreshCw, ScanLine,
  Settings2, ShieldCheck, Smartphone, Sparkles, Square, Star, Trash2, UserRoundCog, WalletCards, X
} from 'lucide-react'
import './styles.css'

type Account = { id:number; phone:string; name:string; authUntil:number; enabled:boolean; autoTasks:boolean; autoDeduct:boolean; availableScore:number; walletBalance:number; todayGained:number; lastScoreSync:number|null; userLogin:boolean; appLogin:boolean }
type Device = { id:number; deviceId:string; officialName:string; alias:string; isDefault:number }
type TaskRun = { id:number; status:string; progress:number; gained:number; message:string; log:string[]; started_at:number; finished_at?:number }
type Dashboard = { account:Account; devices:Device[]; usage:{today:{amount:number;water:number};month:{amount:number;water:number};year:{amount:number;water:number}}; running?:{id:number;device_id:string;started_at:number}; task:TaskRun|null; demo:boolean }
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
  const [phone,setPhone]=useState('13800000000'),[code,setCode]=useState('life798'),[error,setError]=useState(''),[loading,setLoading]=useState(false)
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
  const load=useCallback(async(silent=false)=>{if(!silent)setBusy(true);try{setData(await api('/dashboard'))}catch(e){if((e as Error).message.includes('登录'))onLogout();else setToast((e as Error).message)}finally{setBusy(false)}},[onLogout])
  useEffect(()=>{load();const id=setInterval(()=>load(true),data?.task?.status==='running'||data?.running?3000:15000);return()=>clearInterval(id)},[load,data?.task?.status,data?.running])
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
      {data&&tab==='water'&&<Water data={data} reload={load} notify={setToast}/>}
      {data&&tab==='tasks'&&<Tasks data={data} reload={load} notify={setToast}/>}
      {data&&tab==='ledger'&&<Ledger account={data.account}/>}
    </main>
    <nav className="bottom-nav">{([['water',Droplets,'取水'],['tasks',ListChecks,'任务'],['ledger',History,'账单']] as const).map(([key,Icon,label])=><button key={key} className={tab===key?'active':''} onClick={()=>setTab(key)}><Icon/><span>{label}</span>{key==='tasks'&&data?.task?.status==='running'&&<i/>}</button>)}</nav>
    {toast&&<Toast message={toast} onClose={()=>setToast('')}/>}
  </div>
}

function StatusPill({ok,label}:{ok:boolean;label:string}){return <span className={'status-pill '+(ok?'ok':'bad')}>{ok?<BadgeCheck/>:<CircleAlert/>}{label}</span>}

function Water({data,reload,notify}:{data:Dashboard;reload:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void}){
  const [adding,setAdding]=useState(false),[active,setActive]=useState<string|null>(data.running?.device_id||null),[action,setAction]=useState(false)
  useEffect(()=>setActive(data.running?.device_id||null),[data.running?.device_id])
  const control=async(deviceId:string,stop=false)=>{setAction(true);try{const result=await api<any>(`/water/${stop?'stop':'start'}`,{method:'POST',body:JSON.stringify({deviceId})});notify(stop?`接水完成：${money(result.result.amount)} · 约 ${result.result.waterMl}ml`:result.message);if(stop&&'Notification'in window&&Notification.permission==='granted')new Notification('接水已结束',{body:`本次消费 ${money(result.result.amount)}，估算水量 ${result.result.waterMl}ml`});if(!stop&&'Notification'in window&&Notification.permission==='default')void Notification.requestPermission();setActive(stop?null:deviceId);await reload(true)}catch(e){notify((e as Error).message)}finally{setAction(false)}}
  const patch=async(id:string,payload:object)=>{try{await api('/devices/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify(payload)});notify('设备设置已保存');await reload(true)}catch(e){notify((e as Error).message)}}
  const remove=async(id:string)=>{if(!confirm('确定移除这台设备吗？'))return;await api('/devices/'+encodeURIComponent(id),{method:'DELETE'});notify('设备已移除');await reload(true)}
  const sync=async()=>{try{const x=await api<any>('/devices/sync',{method:'POST'});notify(`已同步 ${x.count} 台服务端设备`);await reload(true)}catch(e){notify((e as Error).message)}}
  const setAutoDeduct=async(enabled:boolean)=>{try{await api('/account/preferences',{method:'PATCH',body:JSON.stringify({autoDeduct:enabled})});notify(`积分自动抵扣已${enabled?'开启':'关闭'}`);await reload(true)}catch(e){notify((e as Error).message)}}
  return <div className="page-grid">
    {data.demo&&<div className="demo-banner"><Sparkles/>当前为演示模式。配置真实上游参数后将自动切换到正式接口。</div>}
    <section className="hero-card">
      <div><span className="eyebrow">当前账号</span><h2>{data.account.name}</h2><p>{data.account.phone} · 授权至 {day(data.account.authUntil)}</p></div>
      <div className="hero-status"><StatusPill ok={data.account.appLogin} label={'用水登录'+(data.account.appLogin?'有效':'待验证')}/><StatusPill ok={data.account.userLogin} label={'积分登录'+(data.account.userLogin?'有效':'待验证')}/><StatusPill ok={data.account.autoDeduct} label={'积分抵扣'+(data.account.autoDeduct?'已开启':'已关闭')}/></div>
    </section>
    <div className="metrics three"><Metric icon={Gauge} label="今日消费" value={money(data.usage.today.amount)} sub={`约 ${data.usage.today.water||0} ml`}/><Metric icon={WalletCards} label="可用积分" value={String(data.account.availableScore)} sub={`约 ${money(data.account.availableScore/1000)}`}/><Metric icon={Sparkles} label="今日获得" value={`+${data.account.todayGained}`} sub="已核验积分变化"/></div>
    <section className="card span-2">
      <div className="section-head"><div><span className="eyebrow">设备控制</span><h2>取水设备</h2></div><div className="row"><label className="compact-switch" title="启动设备前同步到服务端"><input type="checkbox" checked={data.account.autoDeduct} onChange={e=>setAutoDeduct(e.target.checked)}/><span>积分自动抵扣</span></label><button className="ghost small-button" onClick={sync}><RefreshCw/>同步名称</button><button className="primary small-button" onClick={()=>setAdding(true)}><Plus/>添加设备</button></div></div>
      {!data.devices.length?<Empty icon={Droplets} title="还没有设备" text="扫描设备二维码或手动输入编号后即可取水。"/>:<div className="device-list">{data.devices.map(device=>{
        const name=device.alias||device.officialName||`设备 ${device.deviceId.slice(-6)}`,running=active===device.deviceId
        return <article className={'device-row '+(running?'running':'')} key={device.deviceId}>
          <div className="device-icon"><Droplets/></div><div className="device-info"><div><h3>{name}</h3>{device.isDefault?<span className="mini-tag"><Star/>默认</span>:null}{running?<span className="mini-tag live"><i/>运行中</span>:null}</div><p>{device.deviceId}</p></div>
          <div className="device-actions">{running?<button className="danger" disabled={action} onClick={()=>control(device.deviceId,true)}><Square/>停止</button>:<button className="primary" disabled={action||!!active} onClick={()=>control(device.deviceId)}><Play/>开始取水</button>}<button className="icon-button" title="设为默认" onClick={()=>patch(device.deviceId,{isDefault:true})}><Star/></button><button className="icon-button" title="设置别名" onClick={()=>{const alias=prompt('输入设备别名',device.alias||device.officialName);if(alias!==null)void patch(device.deviceId,{alias})}}><Pencil/></button><button className="icon-button danger-text" title="移除" onClick={()=>remove(device.deviceId)}><Trash2/></button></div>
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
  const [raw,setRaw]=useState(''),[alias,setAlias]=useState(''),[scanning,setScanning]=useState(false),[error,setError]=useState(''),video=useRef<HTMLVideoElement>(null),reader=useRef<BrowserQRCodeReader|null>(null)
  const startCamera=async()=>{setScanning(true);setError('');setTimeout(async()=>{try{reader.current=new BrowserQRCodeReader();const controls=await reader.current.decodeFromVideoDevice(undefined,video.current!,result=>{if(result){setRaw(result.getText());controls.stop();setScanning(false)}})}catch(e){setError('无法打开相机，请检查浏览器权限或使用相册');setScanning(false)}},50)}
  const file=async(e:React.ChangeEvent<HTMLInputElement>)=>{const selected=e.target.files?.[0];if(!selected)return;const url=URL.createObjectURL(selected);try{const result=await new BrowserQRCodeReader().decodeFromImageUrl(url);setRaw(result.getText())}catch{setError('图片中没有识别到二维码')}finally{URL.revokeObjectURL(url)}}
  const save=async()=>{setError('');try{await api('/devices',{method:'POST',body:JSON.stringify({raw,alias})});onSaved()}catch(e){setError((e as Error).message)}}
  return <div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&onClose()}><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">绑定设备</span><h2>添加取水设备</h2><p className="muted">扫描机身二维码，或直接输入设备编号。</p>
    {scanning&&<div className="camera"><video ref={video}/><div className="scan-frame"/></div>}
    <div className="scan-buttons"><button className="ghost" onClick={startCamera}><ScanLine/>打开相机扫码</button><label className="ghost file-button"><QrCode/>从相册识别<input type="file" accept="image/*" capture="environment" onChange={file}/></label></div>
    <label>设备编号 / 二维码内容<input value={raw} onChange={e=>setRaw(e.target.value)} placeholder="例如：460088696945"/></label><label>备注（可选）<input value={alias} onChange={e=>setAlias(e.target.value)} placeholder="例如：宿舍楼下"/></label>{error&&<div className="inline-error"><CircleAlert/>{error}</div>}<button className="primary wide" onClick={save} disabled={!raw.trim()}><Plus/>保存设备</button>
  </section></div>
}

function Tasks({data,reload,notify}:{data:Dashboard;reload:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void}){
  const [runs,setRuns]=useState<TaskRun[]>([]),[running,setRunning]=useState(data.task?.status==='running'),[open,setOpen]=useState<number|null>(data.task?.status==='running'?data.task.id:null),wasRunning=useRef(data.task?.status==='running')
  const load=useCallback(async()=>{const x=await api<any>('/tasks');if(wasRunning.current&&!x.active){const latest=x.items?.[0];notify(latest?.status==='success'?`积分任务完成，已核验 +${latest.gained} 分`:`积分任务结束：${latest?.message||'请查看运行记录'}`);if('Notification'in window&&Notification.permission==='granted')new Notification('积分任务已结束',{body:latest?.status==='success'?`已核验增加 ${latest.gained} 积分`:latest?.message||'请查看运行记录'})}wasRunning.current=x.active;setRuns(x.items);setRunning(x.active)},[notify])
  useEffect(()=>{load();const id=setInterval(load,running?2000:12000);return()=>clearInterval(id)},[load,running])
  const run=async()=>{setRunning(true);wasRunning.current=true;if('Notification'in window&&Notification.permission==='default')void Notification.requestPermission();notify('积分任务已提交，正在后台执行');api('/tasks/run',{method:'POST'}).then(()=>{void load();void reload(true)}).catch(e=>{wasRunning.current=false;notify((e as Error).message);setRunning(false)})}
  const latest=runs[0]||data.task
  return <div className="page-grid tasks-page">
    <section className="task-hero span-all"><div className="task-orb"><Sparkles/></div><div><span className="eyebrow">全自动积分中心</span><h2>每天自动签到，积分任务自动完成</h2><p>账号之间最大并行执行，单账号内串行限速；每一步都有运行记录，并核验最终积分变化。</p></div><button className="primary large" disabled={running||!data.account.autoTasks} onClick={run}>{running?<LoaderCircle className="spin"/>:<Play/>}{running?'正在运行':'立即运行全部任务'}</button></section>
    <div className="metrics three span-all"><Metric icon={Sparkles} label="可用积分" value={String(data.account.availableScore)} sub={`约 ${money(data.account.availableScore/1000)}`}/><Metric icon={BadgeCheck} label="今日已获得" value={`+${data.account.todayGained}`} sub="服务端核验结果"/><Metric icon={Clock3} label="自动执行" value={data.account.autoTasks?'每日 09:15':'已暂停'} sub="Asia/Shanghai"/></div>
    {latest&&latest.status==='running'&&<section className="card live-run span-all"><div className="section-head"><div><span className="eyebrow live-label"><i/>实时进度</span><h2>{latest.message||'正在执行积分任务'}</h2></div><b>{latest.progress}%</b></div><div className="progress"><i style={{width:`${latest.progress}%`}}/></div><p>任务在服务器后台继续运行，关闭网页不会中断。</p></section>}
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">账号任务能力</span><h2>任务列表</h2></div><StatusPill ok={data.account.userLogin&&data.account.appLogin} label={data.account.userLogin&&data.account.appLogin?'双端已登录':'部分任务受限'}/></div>
      <div className="mission-grid"><Mission icon={BadgeCheck} title="每日签到" text="优先检查当日状态，未签到时自动领取" enabled/><Mission icon={Activity} title="积分任务" text="读取服务端当日限额，逐项串行执行" enabled/><Mission icon={RefreshCw} title="到账核验" text="执行前后对比积分，记录真实变化" enabled/><Mission icon={ShieldCheck} title="双端任务" text="积分端与用水端合并去重" enabled={data.account.userLogin&&data.account.appLogin}/></div>
      <p className="risk"><CircleAlert/>自动任务可能受平台频率限制或风控；系统不会绕过验证，异常时会停止并保留日志。</p>
    </section>
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">最近执行</span><h2>运行记录</h2></div><button className="icon-button" onClick={load}><RefreshCw/></button></div>{!runs.length?<Empty icon={History} title="暂无运行记录" text="首次自动或手动运行后，进度和核验结果会显示在这里。"/>:<div className="run-list">{runs.map(run=><article key={run.id} className="run-item"><button onClick={()=>setOpen(open===run.id?null:run.id)}><span className={'run-state '+run.status}>{run.status==='success'?<CircleCheck/>:run.status==='running'?<LoaderCircle className="spin"/>:<CircleAlert/>}</span><span><b>{run.message}</b><small>{date(run.started_at)} · {run.status==='running'?`${run.progress}%`:`已核验 +${run.gained} 积分`}</small></span><ChevronRight className={open===run.id?'rotate':''}/></button>{open===run.id&&<div className="run-log">{run.log?.map((line,i)=><p key={i}>{line}</p>)}</div>}</article>)}</div>}</section>
  </div>
}
function Mission({icon:Icon,title,text,enabled}:{icon:any;title:string;text:string;enabled:boolean}){return <div className={'mission '+(!enabled?'disabled':'')}><div><Icon/></div><span><b>{title}</b><small>{text}</small></span><em>{enabled?'已启用':'需双端登录'}</em></div>}

function Ledger({account}:{account:Account}){
  const [type,setType]=useState<'all'|'water'|'score'>('all'),[items,setItems]=useState<LedgerItem[]>([]),[page,setPage]=useState(0),[more,setMore]=useState(false),[loading,setLoading]=useState(false)
  const load=useCallback(async(next=0,append=false)=>{setLoading(true);try{const data=await api<any>(`/ledger?page=${next}${type==='all'?'':`&type=${type}`}`);setItems(old=>append?[...old,...data.items]:data.items);setPage(next);setMore(data.hasMore)}finally{setLoading(false)}},[type])
  useEffect(()=>{load()},[load])
  return <div className="page-grid ledger-page"><section className="balance-card span-all"><div><span className="eyebrow">积分与余额</span><h2>{account.availableScore.toLocaleString()} <small>积分</small></h2><p>约 {money(account.availableScore/1000)} · 钱包 {money(account.walletBalance)}</p></div><div className="score-ring"><Sparkles/><b>¥{(account.availableScore/1000+account.walletBalance).toFixed(2)}</b><span>综合可用</span></div></section>
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">明细记录</span><h2>账单与积分</h2></div><div className="segmented">{(['all','water','score'] as const).map(key=><button key={key} className={type===key?'active':''} onClick={()=>setType(key)}>{key==='all'?'全部':key==='water'?'接水账单':'积分明细'}</button>)}</div></div>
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
  const run=async(id:number)=>{setToast('已提交任务，账号间会并行执行');api('/admin/accounts/'+id+'/tasks',{method:'POST'}).then(()=>{setToast('该账号已进入后台执行');void load()}).catch(e=>setToast((e as Error).message))}
  return <div className="admin-shell"><header className="admin-top"><div className="side-brand"><div className="brand-mark small"><Droplets/></div><div><b>生活 798</b><small>管理控制台</small></div></div><button className="ghost" onClick={exit}><LogOut/>退出后台</button></header><main className="admin-main"><div className="admin-title"><div><span className="eyebrow">多账号自动化</span><h1>账号与授权</h1><p>集中管理登录状态、授权周期和定时积分任务。</p></div><div className="row"><button className="ghost" onClick={()=>setSms(true)}><Smartphone/>短信验证账号</button><button className="primary" onClick={()=>setEditing({} as Account)}><Plus/>添加账号</button></div></div>
    <div className="admin-summary"><Metric icon={UserRoundCog} label="账号总数" value={String(accounts.length)} sub={`${accounts.filter(x=>x.enabled).length} 个已启用`}/><Metric icon={ShieldCheck} label="双端有效" value={String(accounts.filter(x=>x.userLogin&&x.appLogin).length)} sub="可运行完整任务"/><Metric icon={Activity} label="自动任务" value={String(accounts.filter(x=>x.autoTasks).length)} sub="每天 09:15 执行"/></div>
    <section className="card admin-table-card"><div className="section-head"><div><span className="eyebrow">账号池</span><h2>所有账号</h2></div><button className="icon-button" onClick={load}><RefreshCw/></button></div><div className="admin-table"><div className="table-head"><span>账号</span><span>登录状态</span><span>授权</span><span>积分</span><span>自动任务</span><span>操作</span></div>{accounts.map(a=><article key={a.id}><span><b>{a.name}</b><small>{a.phone}</small></span><span className="login-pills"><StatusPill ok={a.appLogin} label="用水"/><StatusPill ok={a.userLogin} label="积分"/></span><span><b>{a.authUntil>Date.now()?'有效':'已到期'}</b><small>{day(a.authUntil)}</small></span><span><b>{a.availableScore}</b><small>约 {money(a.availableScore/1000)}</small></span><span><b>{a.autoTasks?'每日执行':'已暂停'}</b><small>{a.enabled?'账号启用':'账号禁用'}</small></span><span className="row actions"><button className="icon-button" title="立即运行" onClick={()=>run(a.id)}><Play/></button><button className="icon-button" title="编辑" onClick={()=>setEditing(a)}><Pencil/></button><button className="icon-button danger-text" title="删除" onClick={()=>remove(a.id)}><Trash2/></button></span></article>)}</div></section>
  </main>{editing&&<AccountEditor account={editing.id?editing:null} onClose={()=>setEditing(null)} onSave={save}/>} {sms&&<SmsWizard onClose={()=>setSms(false)} onDone={async()=>{setSms(false);setToast('双端短信验证完成');await load()}}/>}{toast&&<Toast message={toast} onClose={()=>setToast('')}/>}</div>
}

function AccountEditor({account,onClose,onSave}:{account:Account|null;onClose:()=>void;onSave:(v:any)=>void}){
  const [phone,setPhone]=useState(account?.phone||''),[name,setName]=useState(account?.name||''),[days,setDays]=useState(30),[enabled,setEnabled]=useState(account?.enabled??true),[autoTasks,setAutoTasks]=useState(account?.autoTasks??true)
  return <div className="modal-backdrop"><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">账号设置</span><h2>{account?'编辑账号':'添加账号'}</h2>{!account&&<label>手机号<input value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))}/></label>}<label>显示名称<input value={name} onChange={e=>setName(e.target.value)} placeholder="例如：宿舍 1 号"/></label><label>{account?'续期天数':'授权天数'}<input type="number" min="1" max="3650" value={days} onChange={e=>setDays(Number(e.target.value))}/></label><label className="switch-row"><span><b>启用账号</b><small>允许登录用户端</small></span><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/></label><label className="switch-row"><span><b>自动积分任务</b><small>加入每日后台调度</small></span><input type="checkbox" checked={autoTasks} onChange={e=>setAutoTasks(e.target.checked)}/></label><button className="primary wide" onClick={()=>onSave({phone,name,days,enabled,autoTasks})}><CircleCheck/>保存设置</button></section></div>
}

function SmsWizard({onClose,onDone}:{onClose:()=>void;onDone:()=>void}){
  const [step,setStep]=useState(1),[platform,setPlatform]=useState<'main'|'app'>('main'),[phone,setPhone]=useState(''),[graph,setGraph]=useState(''),[sms,setSms]=useState(''),[days,setDays]=useState(30),[captcha,setCaptcha]=useState<{key:string;image:string}|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const refresh=async()=>{setCaptcha(await api('/admin/captcha'))};useEffect(()=>{void refresh()},[])
  const send=async()=>{setBusy(true);setError('');try{await api('/admin/sms',{method:'POST',body:JSON.stringify({phone,graphCode:graph,key:captcha?.key,platform})});setStep(2)}catch(e){setError((e as Error).message);void refresh()}finally{setBusy(false)}}
  const verify=async()=>{setBusy(true);setError('');try{await api('/admin/verify',{method:'POST',body:JSON.stringify({phone,smsCode:sms,days,platform})});onDone()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  return <div className="modal-backdrop"><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">对应端重新验证</span><h2>{step===1?'发送短信验证码':'验证并保存账号'}</h2><p className="muted">积分端与用水端需分别验证；本次更新不会覆盖另一个端的登录信息。</p>{step===1?<><div className="segmented platform-select"><button className={platform==='main'?'active':''} onClick={()=>setPlatform('main')}>积分端</button><button className={platform==='app'?'active':''} onClick={()=>setPlatform('app')}>用水端</button></div><label>手机号<input value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))}/></label><label>图形验证码<div className="captcha-row"><input value={graph} onChange={e=>setGraph(e.target.value)}/>{captcha&&<button onClick={refresh}><img src={captcha.image}/></button>}</div></label><button className="primary wide" disabled={busy||phone.length!==11||!graph} onClick={send}>{busy?<LoaderCircle className="spin"/>:<Bell/>}发送{platform==='main'?'积分端':'用水端'}短信</button></>:<><label>短信验证码<input inputMode="numeric" value={sms} onChange={e=>setSms(e.target.value.replace(/\D/g,''))}/></label><label>授权天数<input type="number" value={days} onChange={e=>setDays(Number(e.target.value))}/></label><button className="primary wide" disabled={busy||sms.length<4} onClick={verify}>{busy?<LoaderCircle className="spin"/>:<BadgeCheck/>}完成{platform==='main'?'积分端':'用水端'}验证</button></>}{error&&<div className="inline-error"><CircleAlert/>{error}</div>}</section></div>
}

if('serviceWorker'in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}))
createRoot(document.getElementById('root')!).render(<React.StrictMode><App/></React.StrictMode>)
