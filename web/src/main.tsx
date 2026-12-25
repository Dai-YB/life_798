import React, { createContext, useContext, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { BrowserQRCodeReader, IScannerControls } from '@zxing/browser'
import {
  Activity, BadgeCheck, Bell, CalendarClock, ChevronDown, ChevronRight, CircleAlert, CircleCheck, Droplets, Eye, EyeOff, Gauge,
  History, KeyRound, LoaderCircle, LogOut, Pause, Pencil, Play, Plus, QrCode, RefreshCw, RotateCcw, ScanLine,
  ShieldCheck, Smartphone, Sparkles, Square, Star, Trash2, UserRoundCog, WalletCards, X
} from 'lucide-react'
import './styles.css'

type LoginState = 'missing'|'unknown'|'valid'|'expired'
type Account = { id:number; phone:string; name:string; hasAccessCode:boolean; mustChangeAccessCode?:boolean; pendingWater?:boolean; pendingExchange?:boolean; authUntil:number; activeWaterCount?:number; enabled:boolean; autoTasks:boolean; autoDeduct:boolean; availableScore:number; walletBalance:number; todayGained:number; lastScoreSync:number|null; userLogin:boolean; appLogin:boolean; userLoginState:LoginState; appLoginState:LoginState }
type Device = { id:number; deviceId:string; officialName:string; alias:string; isDefault:number }
type TaskRun = { id:number; status:string; progress:number; gained:number; message:string; log:string[]; started_at:number; finished_at?:number }
type WaterResult = { amount?:number; paidAmount?:number; paymentType?:number; score?:number; waterMl?:number; billId?:string; estimatedWater?:boolean; message?:string; settlementTimedOut?:boolean }
type WaterSession = { id:number; device_id:string; status:string; started_at:number; finished_at?:number|null; result:WaterResult&{uncertainStart?:boolean}; canStop?:boolean; canRestart?:boolean }
type ScoreExchangeReminder = { pending:boolean; cycle:number; availableScore:number; minimumScore:number }
type Dashboard = { account:Account; devices:Device[]; usage:{today:{amount:number;water:number};month:{amount:number;water:number};year:{amount:number;water:number}}; runningSessions:WaterSession[]; recentWater:WaterSession[]; running?:WaterSession; latestWater?:WaterSession|null; scoreExchangeReminder?:ScoreExchangeReminder|null; pausingTasks?:boolean; demo:boolean }
type LedgerItem = { id:number; kind:'water'|'score'; title:string; amount_yuan:number; score_change:number; water_ml:number|null; occurred_at:number; details:{bill?:{type:number;payment:number;scoreDiscount:number}} }
type AdminTaskRun = TaskRun&{ account_id:number; accountName?:string; accountPhone?:string; pause_requested?:number; canVerify?:number }
type SmsTarget = { phone?:string }
type TaskSettings = { cron:string; enabled:boolean; intervalSeconds:number }

async function api<T=any>(path:string, options:RequestInit={}) {
  const response = await fetch('/api'+path, { ...options, headers:{ 'Content-Type':'application/json', ...(options.headers||{}) } })
  const data = await response.json().catch(()=>({}))
  if (!response.ok) {
    const error=Object.assign(new Error(data.error || '请求失败，请稍后重试'),{status:response.status,code:data.code,data})
    throw error
  }
  return data as T
}
const AccountContext=createContext<number|null>(null)
function useAccountApi(){
  const accountId=useContext(AccountContext)
  return useCallback(<T=any,>(path:string,options:RequestInit={})=>api<T>(path,{...options,headers:{...options.headers,...(accountId?{'X-Account-Id':String(accountId)}:{})}}),[accountId])
}
const money=(value:number)=>`¥${Number(value||0).toFixed(2)}`
const alipayKey=(id:number)=>`life798:alipay-fallback:${id}`
const paymentName=(type?:number)=>type===21?'支付宝免密':type===91?'钱包':''
function billSummary(bill:LedgerItem['details']['bill']){
  if(!bill||!paymentName(bill.type))return ''
  const points=Math.round(bill.scoreDiscount*1000)
  return ` · ${paymentName(bill.type)}实付 ${money(bill.payment)}${points>0?` · 抵扣 ${points} 积分`:''}`
}
const date=(value:number)=>new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(value)
const day=(value:number)=>new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'}).format(value)
const mask=(phone:string)=>phone.replace(/(\d{3})\d{4}(\d{4})/,'$1****$2')
const cronToTime=(cron:string)=>{const [minute,hour]=cron.trim().split(/\s+/);return /^\d+$/.test(hour||'')&&/^\d+$/.test(minute||'')?`${hour.padStart(2,'0')}:${minute.padStart(2,'0')}`:'09:15'}
const timeToCron=(value:string)=>{const [hour,minute]=value.split(':');return `${Number(minute)} ${Number(hour)} * * *`}

function Toast({message,onClose}:{message:string,onClose:()=>void}){
  useEffect(()=>{const id=setTimeout(onClose,3500);return()=>clearTimeout(id)},[message,onClose])
  return <div className="toast"><CircleCheck size={18}/><span>{message}</span></div>
}

function ExchangeReadyNotice({reminder,onLater,onExchange}:{reminder:ScoreExchangeReminder;onLater:()=>void;onExchange:()=>void}){
  return <div className="modal-backdrop"><section className="modal exchange-ready-modal"><button className="modal-close" aria-label="暂不兑换" onClick={onLater}><X/></button><div className="exchange-ready-mark"><WalletCards/></div><span className="eyebrow">积分已达到兑换门槛</span><h2>现在可以兑换到钱包</h2><p className="muted">当前可用 {reminder.availableScore.toLocaleString()} 积分，已达到 {reminder.minimumScore} 积分最低兑换要求。本轮只提醒这一次。</p><div className="exchange-ready-actions"><button className="ghost" onClick={onLater}>稍后再说</button><button className="primary" onClick={onExchange}><WalletCards/>去兑换</button></div></section></div>
}

function PasswordField({value,onChange,ariaLabel='显示密码',...props}:{value:string;onChange:(event:React.ChangeEvent<HTMLInputElement>)=>void;ariaLabel?:string}&Omit<React.InputHTMLAttributes<HTMLInputElement>,'type'|'value'|'onChange'>){
  const [visible,setVisible]=useState(false)
  return <div className="password-input-wrap"><input {...props} type={visible?'text':'password'} value={value} onChange={onChange}/><button type="button" aria-label={visible?'隐藏密码':ariaLabel} title={visible?'隐藏密码':ariaLabel} onClick={()=>setVisible(current=>!current)}>{visible?<EyeOff/>:<Eye/>}</button></div>
}

function Login({onLogin,onCancel}:{onLogin:(account:Account)=>void;onCancel?:()=>void}){
  const [phone,setPhone]=useState(''),[code,setCode]=useState(''),[error,setError]=useState(''),[loading,setLoading]=useState(false)
  const submit=async(e:React.FormEvent)=>{e.preventDefault();setLoading(true);setError('');try{const data=await api<{account:Account}>('/auth/login',{method:'POST',body:JSON.stringify({phone,code})});onLogin(data.account)}catch(e){setError((e as Error).message)}finally{setLoading(false)}}
  return <main className={onCancel?"login-page add-account-page":"login-page"}>
    {onCancel&&<button className="back-link" onClick={onCancel}>← 返回已登录账号</button>}
    <div className="login-brand"><div className="brand-mark"><Droplets/></div><div><h1>生活 798</h1><p>取水与账单服务</p></div></div>
    <section className="login-card">
      <div className="eyebrow"><ShieldCheck size={16}/> 安全访问</div>
      <h2>{onCancel?'登录另一个账号':'手机号登录'}</h2><p className="muted">{onCancel?'登录后可以随时切换，其他账号会保持登录。':'登录后台已授权的手机号，7 天内访问会自动续期。'}</p>
      <form onSubmit={submit}>
        <label>手机号<input inputMode="numeric" autoComplete="tel" value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))} placeholder="请输入手机号"/></label>
        <label>访问口令<PasswordField autoComplete="current-password" value={code} onChange={e=>setCode(e.target.value)} placeholder="请输入访问口令"/></label>
        {error&&<div className="inline-error"><CircleAlert size={16}/>{error}</div>}
        <button className="primary wide" disabled={loading}>{loading?<LoaderCircle className="spin"/>:<Smartphone/>}{loading?'正在登录':'登录'}</button>
      </form>
    </section>
    <p className="legal">仅限管理本人有权使用的账号和设备 · 非官方服务</p>
  </main>
}

const isAdminPath=()=>location.pathname.replace(/\/+$/,'')==='/life798'
function App(){
  const [adminMode,setAdminMode]=useState(isAdminPath)
  useEffect(()=>{const fn=()=>setAdminMode(isAdminPath());addEventListener('popstate',fn);return()=>removeEventListener('popstate',fn)},[])
  if(adminMode)return <Admin onBack={()=>{history.pushState({},'', '/');setAdminMode(false)}}/>
  return <UserApp/>
}

function UserApp(){
  const [account,setAccount]=useState<Account|null>(null),[accounts,setAccounts]=useState<Account[]>([]),[checking,setChecking]=useState(true)
  const [choosing,setChoosing]=useState(false),[adding,setAdding]=useState(false),[switching,setSwitching]=useState(false),[error,setError]=useState('')
  const apply=useCallback((next:{account?:Account|null;accounts?:Account[]})=>{setAccount(next.account||null);setAccounts(next.accounts||[]);if(next.account)sessionStorage.setItem('life798:active-account',String(next.account.id));else sessionStorage.removeItem('life798:active-account')},[])
  const refreshAuth=useCallback(async()=>{try{apply(await api('/auth/me'))}catch{apply({})}},[apply])
  useEffect(()=>{
    const stored=sessionStorage.getItem('life798:active-account')
    const restore=stored?api('/auth/me',{headers:{'X-Account-Id':stored}}).then(apply).catch(refreshAuth):refreshAuth()
    void restore.finally(()=>setChecking(false))
  },[apply,refreshAuth])
  const loggedIn=async(next:Account)=>{sessionStorage.removeItem(alipayKey(next.id));setAdding(false);setChoosing(false);apply({account:next,accounts});await refreshAuth()}
  const choose=async(next:Account)=>{if(switching)return;setSwitching(true);setError('');try{apply(await api('/auth/switch',{method:'POST',headers:account?{'X-Account-Id':String(account.id)}:{},body:JSON.stringify({accountId:next.id})}));setChoosing(false)}catch(e){setError((e as Error).message)}finally{setSwitching(false)}}
  const logout=async(scope:'current'|'all')=>{
    const send=(confirmRunning=false)=>api<any>('/auth/logout',{method:'POST',body:JSON.stringify({scope,accountId:account?.id,confirmRunning})})
    let result
    try{result=await send()}catch(e){
      if((e as {code?:string}).code!=='WATER_LOGOUT_CONFIRM')throw e
      if(!confirm((e as Error).message))return
      result=await send(true)
    }
    for(const item of accounts)if(scope==='all'||item.id===account?.id)sessionStorage.removeItem(alipayKey(item.id))
    apply(result);setChoosing(false)
  }
  const openAccounts=()=>{setChoosing(true);setError('');void api<any>('/auth/accounts',{headers:account?{'X-Account-Id':String(account.id)}:{}}).then(result=>setAccounts(result.accounts)).catch(e=>setError(e.message))}
  if(checking)return <div className="splash"><div className="brand-mark"><Droplets/></div><LoaderCircle className="spin"/></div>
  if(!account||adding)return <Login onLogin={loggedIn} onCancel={account?()=>setAdding(false):undefined}/>
  return <AccountContext.Provider value={account.id}>
    <Portal key={account.id} initialAccount={account} onSessionExpired={refreshAuth} onAccounts={openAccounts} onLogout={logout}/>
    {choosing&&<div className="modal-backdrop"><section className="modal account-switcher" role="dialog" aria-modal="true" aria-labelledby="switch-account-title"><button className="modal-close" aria-label="关闭账号切换" disabled={switching} onClick={()=>setChoosing(false)}><X/></button><span className="eyebrow">我的账号</span><h2 id="switch-account-title">切换账号</h2><p className="muted">设备、积分、钱包和账单随账号一起切换。</p><div className="account-options">{accounts.map(item=><button key={item.id} className={'account-option '+(item.id===account.id?'selected':'')} disabled={switching} onClick={()=>void choose(item)}><span className="account-avatar">{item.name.slice(0,1)}</span><span><b>{item.name}</b><small>{mask(item.phone)}</small><small>{item.availableScore} 积分 · 钱包 {money(item.walletBalance)}</small>{!!item.activeWaterCount&&<small className="water-active-hint">{item.activeWaterCount} 个接水口正在运行</small>}</span>{item.id===account.id?<CircleCheck/>:<ChevronRight/>}</button>)}</div>{error&&<div className="inline-error">{error}</div>}<button className="ghost wide add-account-button" disabled={switching} onClick={()=>{setChoosing(false);setAdding(true)}}><Plus/>登录另一个账号</button>{switching&&<p className="helper"><LoaderCircle className="spin"/>正在切换账号</p>}</section></div>}
  </AccountContext.Provider>
}

function Portal({initialAccount,onSessionExpired,onAccounts,onLogout}:{initialAccount:Account;onSessionExpired:()=>void;onAccounts:()=>void;onLogout:(scope:'current'|'all')=>Promise<void>}){
  const api=useAccountApi()
  const [logoutOpen,setLogoutOpen]=useState(false),[loggingOut,setLoggingOut]=useState(false)
  const alive=useRef(true),loadGeneration=useRef(0)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;loadGeneration.current++}},[])
  const [tab,setTab]=useState<'water'|'ledger'>('water'),[data,setData]=useState<Dashboard|null>(null),[toast,setToast]=useState(''),[busy,setBusy]=useState(false),[changingAccessCode,setChangingAccessCode]=useState(false),[scoreReminder,setScoreReminder]=useState<ScoreExchangeReminder|null>(null),[exchangePrompt,setExchangePrompt]=useState(0)
  const observedWaterIds=useRef(new Set<number>()),notifiedWaterIds=useRef(new Set<number>()),notifiedScoreCycles=useRef(new Set<number>())
  const load=useCallback(async(silent=false)=>{if(!alive.current)return;const generation=++loadGeneration.current;if(!silent)setBusy(true);try{const next=await api<Dashboard>('/dashboard');if(!alive.current||generation!==loadGeneration.current)return;setData(next);const reminder=next.scoreExchangeReminder;if(reminder?.pending&&!notifiedScoreCycles.current.has(reminder.cycle)){notifiedScoreCycles.current.add(reminder.cycle);setScoreReminder(reminder);void api('/account/score-exchange-reminder/ack',{method:'POST',keepalive:true}).catch(()=>{})}}catch(e){if(!alive.current||generation!==loadGeneration.current)return;if((e as Error&{status?:number}).status===401)onSessionExpired();else setToast((e as Error).message)}finally{if(alive.current&&generation===loadGeneration.current)setBusy(false)}},[api,onSessionExpired])
  const notifyWaterSettlement=useCallback((sessionId:number,result:WaterResult)=>{
    if(!alive.current||!sessionId||notifiedWaterIds.current.has(sessionId))return
    const amount=Number(result.amount),waterMl=Number(result.waterMl),score=Number(result.score||0)
    if(!Number.isFinite(amount)||!Number.isFinite(waterMl))return
    notifiedWaterIds.current.add(sessionId)
    const paid=result.paidAmount===undefined?'':` · ${paymentName(result.paymentType)}实付 ${money(result.paidAmount)}`
    const detail=`总计 ${money(amount)} · 约 ${waterMl}ml${score>0?` · 抵扣 ${score} 积分`:''}${paid}`
    setToast(`接水完成：${detail}`)
    if('Notification'in window&&Notification.permission==='granted')new Notification('接水已结束',{body:detail})
  },[])
  const waterBusy=!!data?.pausingTasks||!!data?.runningSessions.length||!!data?.recentWater.some(item=>item.status==='settlement_pending')
  useEffect(()=>{if(changingAccessCode)return;void load();const id=setInterval(()=>void load(true),waterBusy?1500:15000);return()=>clearInterval(id)},[load,waterBusy,changingAccessCode])
  useEffect(()=>{
    for(const session of data?.recentWater||[]){
      if(['starting','running','stopping','reconciling','settlement_pending'].includes(session.status))observedWaterIds.current.add(session.id)
      if(!observedWaterIds.current.has(session.id))continue
      if(session.status==='finished'&&!session.result.settlementTimedOut){notifyWaterSettlement(session.id,session.result);observedWaterIds.current.delete(session.id)}
      else if(session.status==='failed'){setToast(session.result.message||'接水口启动未成功，请检查设备状态');observedWaterIds.current.delete(session.id)}
    }
  },[data?.recentWater,notifyWaterSettlement])
  const logout=async(scope:'current'|'all')=>{setLoggingOut(true);try{await onLogout(scope)}catch(e){setToast((e as Error).message)}finally{setLoggingOut(false)}}
  const account=data?.account||initialAccount
  return <div className="app-shell">
    <aside className="side-nav">
      <div className="side-brand"><div className="brand-mark small"><Droplets/></div><b>生活 798</b></div>
      <nav>{([['water',Droplets,'取水'],['ledger',History,'账单']] as const).map(([key,Icon,label])=><button key={key} className={tab===key?'active':''} onClick={()=>setTab(key)}><Icon/>{label}</button>)}</nav>
      <button className="side-account" onClick={onAccounts}><span><b>{account.name}</b><small>{mask(account.phone)}</small></span><ChevronDown/></button>
    </aside>
    <main className="main-area">
      <header className="topbar"><div><p className="eyebrow">生活 798 · 控制台</p><h1>{tab==='water'?'取水中心':'账单'}</h1></div><div className="top-actions"><button className="icon-button" aria-label="刷新" onClick={()=>load()}><RefreshCw className={busy?'spin':''}/></button><button className="user-chip" onClick={onAccounts}><span>{account.name.slice(0,1)}</span><div><b>{account.name}</b><small>{mask(account.phone)}</small></div><ChevronDown/></button></div></header>
      {data&&tab==='water'&&<Water data={data} onAccounts={onAccounts} reload={load} notify={setToast} notifySettlement={notifyWaterSettlement}/>}
      {data&&tab==='ledger'&&<Ledger account={data.account} exchangePrompt={exchangePrompt} reloadDashboard={load} notify={setToast} onLogout={()=>setLogoutOpen(true)} onAccessCodeChanged={onSessionExpired} onChangingAccessCode={setChangingAccessCode}/>}
    </main>
    <nav className="bottom-nav">{([['water',Droplets,'取水'],['ledger',History,'账单']] as const).map(([key,Icon,label])=><button key={key} className={tab===key?'active':''} onClick={()=>setTab(key)}><Icon/><span>{label}</span></button>)}</nav>
    {logoutOpen&&<div className="modal-backdrop"><section className="modal logout-modal" role="dialog" aria-modal="true" aria-labelledby="logout-title"><button className="modal-close" aria-label="取消退出" disabled={loggingOut} onClick={()=>setLogoutOpen(false)}><X/></button><span className="eyebrow">登录管理</span><h2 id="logout-title">退出登录</h2><p className="muted">当前账号：{account.name} · {mask(account.phone)}</p>{!!data?.runningSessions.length&&<p className="risk">当前账号仍有接水口运行，退出登录不会停止设备。</p>}<button className="ghost wide" disabled={loggingOut} onClick={()=>void logout('current')}><LogOut/>只退出当前账号</button><button className="danger wide" disabled={loggingOut} onClick={()=>void logout('all')}><LogOut/>退出本机全部账号</button></section></div>}
    {scoreReminder&&<ExchangeReadyNotice reminder={scoreReminder} onLater={()=>setScoreReminder(null)} onExchange={()=>{setScoreReminder(null);setTab('ledger');setExchangePrompt(value=>value+1)}}/>}
    {toast&&<Toast message={toast} onClose={()=>setToast('')}/>}
  </div>
}

function StatusPill({ok,label}:{ok:boolean;label:string}){return <span className={'status-pill '+(ok?'ok':'bad')}>{ok?<BadgeCheck/>:<CircleAlert/>}{label}</span>}
function LoginStatusPill({state,label,compact=false}:{state:LoginState;label:string;compact?:boolean}){
  const valid=state==='valid',expired=state==='expired',text=valid?'有效':expired?'已过期':state==='unknown'?'待核验':'未验证'
  return <span className={'status-pill '+(valid?'ok':expired?'bad':'warn')}>{valid?<BadgeCheck/>:<CircleAlert/>}{label}{compact?'': '登录'}{text}</span>
}

function Water({data,onAccounts,reload,notify,notifySettlement}:{data:Dashboard;onAccounts:()=>void;reload:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void;notifySettlement:(sessionId:number,result:WaterResult)=>void}){
  const api=useAccountApi()
  const fallbackKey=alipayKey(data.account.id)
  const [allowAlipayFallback,setAllowAlipayFallback]=useState(()=>sessionStorage.getItem(fallbackKey)==='yes')
  const [adding,setAdding]=useState(false),[actions,setActions]=useState<Record<string,boolean>>({}),[localSessions,setLocalSessions]=useState<Record<string,WaterSession|null>>({})
  const inFlight=useRef(new Set<string>())
  const mounted=useRef(true)
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  useEffect(()=>setLocalSessions({}),[data.runningSessions])
  const sessions=new Map(data.runningSessions.map(session=>[session.device_id,session]))
  for(const [id,session] of Object.entries(localSessions)){if(session)sessions.set(id,session);else sessions.delete(id)}
  const control=async(deviceId:string,stop=false)=>{
    if(inFlight.current.has(deviceId))return
    inFlight.current.add(deviceId);setActions(old=>({...old,[deviceId]:true}))
    try{
      const body=stop?{deviceId,sessionId:sessions.get(deviceId)?.id}:{deviceId,allowAlipayFallback}
      const response=await api<any>(`/water/${stop?'stop':'start'}`,{method:'POST',body:JSON.stringify(body)})
      if(stop){
        if(response.result)notifySettlement(response.sessionId,response.result)
        else notify(response.message||'设备已停止')
        setLocalSessions(old=>({...old,[deviceId]:null}))
      }else{
        setLocalSessions(old=>({...old,[deviceId]:{id:response.sessionId,device_id:deviceId,status:response.pending?'reconciling':'running',started_at:Date.now(),result:{uncertainStart:response.pending,paymentType:response.paymentType},canStop:true}}))
        notify(response.message||'设备已启动')
        if('Notification'in window&&Notification.permission==='default')void Notification.requestPermission()
      }
      // The command has returned. Don't keep this outlet locked behind a dashboard refresh.
      void reload(true)
    }catch(e){
      const error=e as Error&{code?:string;data?:{runId?:number}}
      if(!mounted.current)return
      if(!stop&&error.code==='SCORE_TASK_ACTIVE'&&error.data?.runId){
        if(confirm(`${error.message}\n要优先取水，安全暂停后续积分任务吗？\n已发请求会先处理，暂停后需再次点击开始取水。`)){
          try{
            const result=await api('/water/pause-tasks',{method:'POST',body:JSON.stringify({deviceId,runId:error.data.runId})})
            notify(result.message)
          }catch(pauseError){notify((pauseError as Error).message)}
        }
      }else notify(error.message)
      void reload(true)
    }finally{inFlight.current.delete(deviceId);setActions(old=>({...old,[deviceId]:false}))}
  }
  const patch=async(id:string,payload:object)=>{try{await api('/devices/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify(payload)});notify('设备设置已保存');await reload(true)}catch(e){notify((e as Error).message)}}
  const remove=async(id:string)=>{if(sessions.has(id)){notify('运行中的设备不能移除，请先停止取水');return}if(!confirm('确定移除这台设备吗？'))return;try{await api('/devices/'+encodeURIComponent(id),{method:'DELETE'});notify('设备已移除');await reload(true)}catch(e){notify((e as Error).message)}}
  const sync=async()=>{try{const x=await api<any>('/devices/sync',{method:'POST'});notify(`已更新 ${x.count} 台已添加设备的名称`);await reload(true)}catch(e){notify((e as Error).message)}}
  return <div className="page-grid">
    {data.demo&&<div className="demo-banner"><Sparkles/>当前为演示模式。配置真实上游参数后将自动切换到正式接口。</div>}
    <section className="hero-card">
      <div className="hero-account"><span className="eyebrow">当前账号</span><h2>{data.account.name}</h2><p>{data.account.phone} · 授权至 {day(data.account.authUntil)}</p><button className="ghost small-button account-switch-button" onClick={onAccounts}><UserRoundCog/>切换账号<ChevronDown/></button></div>
      <div className="hero-status"><LoginStatusPill state={data.account.appLoginState} label="用水"/><LoginStatusPill state={data.account.userLoginState} label="积分"/><StatusPill ok label="积分优先抵扣"/></div>
    </section>
    <div className="metrics three"><Metric icon={Gauge} label="今日消费" value={money(data.usage.today.amount)} sub={`约 ${data.usage.today.water||0} ml`}/><Metric icon={WalletCards} label="可用积分" value={String(data.account.availableScore)} sub={`约 ${money(data.account.availableScore/1000)}`}/><Metric icon={Sparkles} label="今日获得" value={`+${data.account.todayGained}`} sub="全部积分收入流水"/></div>
    <section className="card span-2">
      <div className="section-head"><div><span className="eyebrow">设备控制</span><h2>取水设备</h2></div><div className="row"><button className="ghost small-button" onClick={sync}><RefreshCw/>同步名称</button><button className="primary small-button" onClick={()=>setAdding(true)}><Plus/>添加设备</button></div></div>
      {data.pausingTasks&&<p role="status" className="helper"><LoaderCircle className="spin"/>正在安全暂停积分任务。提示消失后，请再次点击「开始取水」，设备不会自动启动。</p>}
      <label className="compact-switch water-payment">
        <input type="checkbox" checked={allowAlipayFallback} disabled={Object.values(actions).some(Boolean)} onChange={e=>{
          const enabled=e.target.checked
          if(enabled)sessionStorage.setItem(fallbackKey,'yes');else sessionStorage.removeItem(fallbackKey)
          setAllowAlipayFallback(enabled)
        }}/>
        <span><b>钱包支付失败时尝试支付宝免密</b><small>仅限当前账号和标签页。需已签约，积分抵扣后的差额可能从支付宝扣款。</small></span>
      </label>
      {!data.devices.length?<Empty icon={Droplets} title="还没有设备" text="扫描设备二维码或手动输入编号后即可取水。"/>:<div className="device-list">{data.devices.map(device=>{
        const name=device.alias||device.officialName||`设备 ${device.deviceId.slice(-6)}`,session=sessions.get(device.deviceId),running=!!session&&!session.canRestart,action=!!actions[device.deviceId]
        const waterStatus=session?.status||''
        const statusLabel=waterStatus==='starting'?'启动中':waterStatus==='running'?'运行中':waterStatus==='stopping'?'停止中':waterStatus==='reconciling'?(session?.result.uncertainStart?'确认启动中':'确认停止中'):waterStatus==='settlement_pending'?'已停止':'处理中'
        const canStop=waterStatus==='running'||!!session?.canStop
        return <article className={'device-row '+(running?'running':'')} key={device.deviceId}>
          <div className="device-icon"><Droplets/></div><div className="device-info"><div><h3>{name}</h3>{device.isDefault?<span className="mini-tag"><Star/>默认</span>:null}{running?<span className="mini-tag live"><i/>{statusLabel}</span>:null}</div><p>{device.deviceId}{running&&paymentName(session?.result.paymentType)?` · ${paymentName(session?.result.paymentType)}`:''}</p></div>
          <div className="device-actions">{running?<button className="danger" disabled={action||!canStop} onClick={()=>control(device.deviceId,true)}>{canStop?<Square/>:<LoaderCircle className="spin"/>}{action?'正在停止':canStop?'停止':statusLabel}</button>:<button className="primary" disabled={action} onClick={()=>control(device.deviceId)}>{action?<LoaderCircle className="spin"/>:<Play/>}{action?'正在启动':'开始取水'}</button>}<button className="icon-button" title="设为默认" onClick={()=>patch(device.deviceId,{isDefault:true})}><Star/></button><button className="icon-button" title="设置别名" onClick={()=>{const alias=prompt('输入设备别名',device.alias||device.officialName);if(alias!==null)void patch(device.deviceId,{alias})}}><Pencil/></button><button className="icon-button danger-text" disabled={running} title={running?'请先等待当前取水流程结束':'移除'} onClick={()=>remove(device.deviceId)}><Trash2/></button></div>
        </article>})}</div>}
      <p className="helper"><CircleAlert/>积分自动抵扣固定开启，每次启动前都会确认。直接抵扣无需先兑换；也可在账单页将积分兑换到钱包。实际扣费与积分抵扣以官方完成账单为准。</p>
    </section>
    <section className="card stats-card"><div className="section-head"><div><span className="eyebrow">本地优先统计</span><h2>消费概览</h2></div></div><div className="period-list"><Period label="今日" amount={data.usage.today.amount} water={data.usage.today.water}/><Period label="本月" amount={data.usage.month.amount} water={data.usage.month.water}/><Period label="本年" amount={data.usage.year.amount} water={data.usage.year.water}/></div><p className="helper">以本服务已同步和确认的接水记录为准。</p></section>
    {adding&&<AddDevice onClose={()=>setAdding(false)} onSaved={async()=>{setAdding(false);notify('设备已保存到当前账号');await reload(true)}}/>}
  </div>
}

function Metric({icon:Icon,label,value,sub}:{icon:any;label:string;value:string;sub:string}){return <div className="metric"><div className="metric-icon"><Icon/></div><div><span>{label}</span><strong>{value}</strong><small>{sub}</small></div></div>}
function Period({label,amount,water}:{label:string;amount:number;water:number}){return <div><span>{label}</span><strong>{money(amount)}</strong><small>约 {water||0} ml</small></div>}
function Empty({icon:Icon,title,text}:{icon:any;title:string;text:string}){return <div className="empty"><div><Icon/></div><h3>{title}</h3><p>{text}</p></div>}

function AddDevice({onClose,onSaved}:{onClose:()=>void;onSaved:()=>void}){
  const api=useAccountApi()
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

function AccessCodeChange({onClose,onDone}:{onClose:()=>void;onDone:()=>void}){
  const api=useAccountApi()
  const [currentCode,setCurrentCode]=useState(''),[newCode,setNewCode]=useState(''),[confirmCode,setConfirmCode]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[done,setDone]=useState(false)
  const strong=newCode.length>=12&&newCode.length<=128&&/[a-z]/.test(newCode)&&/[A-Z]/.test(newCode)&&/\d/.test(newCode)&&/[^A-Za-z0-9]/.test(newCode)
  const matches=!!newCode&&newCode===confirmCode
  const submit=async(e:React.FormEvent)=>{e.preventDefault();setBusy(true);setError('');try{await api('/account/access-code',{method:'POST',body:JSON.stringify({currentCode,newCode,confirmCode})});setDone(true)}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  return <div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&onClose()}><section className="modal access-code-modal">
    {!done&&<button className="modal-close" aria-label="关闭修改口令" onClick={onClose}><X/></button>}
    {done?<div className="access-code-success"><div className="success-mark"><CircleCheck/></div><span className="eyebrow">修改成功</span><h2>访问口令已更新</h2><p className="muted">为保护账号，原登录状态已经失效，请使用新口令重新登录。</p><button className="primary wide" onClick={onDone}><LogOut/>重新登录</button></div>:<><span className="eyebrow"><KeyRound/> 账户安全</span><h2>修改访问口令</h2><p className="muted">此操作完全自愿。需要先校验当前口令，并重复输入新口令完成确认。</p><form onSubmit={submit}><label>当前访问口令<PasswordField autoComplete="current-password" value={currentCode} onChange={e=>setCurrentCode(e.target.value)} placeholder="请输入当前口令" autoFocus/></label><label>新访问口令<PasswordField autoComplete="new-password" value={newCode} onChange={e=>setNewCode(e.target.value)} placeholder="至少 12 位强口令"/><small className={'field-hint '+(newCode&&!strong?'bad':'')}>需包含大写字母、小写字母、数字和符号。</small></label><label>再次输入新口令<PasswordField autoComplete="new-password" value={confirmCode} onChange={e=>setConfirmCode(e.target.value)} placeholder="请再次输入新口令"/><small className={'field-hint '+(confirmCode&&!matches?'bad':'')}>{confirmCode&&!matches?'两次输入不一致':'再次输入用于确认'}</small></label>{error&&<div className="inline-error"><CircleAlert/>{error}</div>}<button className="primary wide" disabled={busy||!currentCode||!strong||!matches}>{busy?<LoaderCircle className="spin"/>:<ShieldCheck/>}{busy?'正在修改':'确认修改并重新登录'}</button></form></>}
  </section></div>
}

function Ledger({account,exchangePrompt,reloadDashboard,notify,onLogout,onAccessCodeChanged,onChangingAccessCode}:{onLogout:()=>void;account:Account;exchangePrompt:number;reloadDashboard:(silent?:boolean)=>Promise<void>;notify:(v:string)=>void;onAccessCodeChanged:()=>void;onChangingAccessCode:(open:boolean)=>void}){
  const api=useAccountApi()
  const [type,setType]=useState<'all'|'water'|'score'>('all'),[items,setItems]=useState<LedgerItem[]>([]),[page,setPage]=useState(0),[more,setMore]=useState(false),[loading,setLoading]=useState(false),[syncing,setSyncing]=useState(false),[changingCode,setChangingCode]=useState(false),[exchangeOpen,setExchangeOpen]=useState(false),initialSync=useRef(false),syncInFlight=useRef(false)
  const load=useCallback(async(next=0,append=false)=>{setLoading(true);try{const data=await api<any>(`/ledger?page=${next}${type==='all'?'':`&type=${type}`}`);setItems(old=>append?[...old,...data.items]:data.items);setPage(next);setMore(data.hasMore)}catch(e){notify(`本地记录读取失败：${(e as Error).message}`)}finally{setLoading(false)}},[type,notify])
  const sync=useCallback(async(manual=false)=>{if(syncInFlight.current)return;syncInFlight.current=true;setSyncing(true);try{const result=await api<any>('/account/sync',{method:'POST'});await load();await reloadDashboard(true);if(manual)notify(result.message||'账单与积分已同步')}catch(e){notify(`同步失败，已保留本地记录：${(e as Error).message}`)}finally{syncInFlight.current=false;setSyncing(false)}},[load,notify,reloadDashboard])
  useEffect(()=>{let cancelled=false;void(async()=>{await load();if(cancelled||initialSync.current)return;initialSync.current=true;await sync(false)})();return()=>{cancelled=true}},[load,sync])
  useEffect(()=>{if(exchangePrompt>0)setExchangeOpen(true)},[exchangePrompt])
  return <div className="page-grid ledger-page"><section className="balance-card span-all"><div><span className="eyebrow">积分与余额</span><h2>{account.availableScore.toLocaleString()} <small>积分</small></h2><p>约 {money(account.availableScore/1000)} · 钱包 {money(account.walletBalance)}</p></div><div className="score-ring"><Sparkles/><b>¥{(account.availableScore/1000+account.walletBalance).toFixed(2)}</b><span>综合可用</span></div></section>
    <section className="card span-all exchange-entry"><div><span className="eyebrow"><WalletCards/> 积分钱包</span><h2>兑换积分到钱包</h2><p>最新版客户端提供 100 / 1000 积分档位；兑换成功并核验官方账单后，余额会自动刷新。</p></div><button className="primary" onClick={()=>setExchangeOpen(true)}><WalletCards/>{account.pendingExchange?'核验上一笔兑换':'立即兑换'}</button></section>
    <section className="card span-all"><div className="section-head"><div><span className="eyebrow">明细记录</span><h2>账单与积分</h2></div><div className="ledger-actions"><button className="ghost small-button" disabled={syncing} onClick={()=>void sync(true)}><RefreshCw className={syncing?'spin':''}/>{syncing?'同步中':'同步账单'}</button><div className="segmented">{(['all','water','score'] as const).map(key=><button key={key} className={type===key?'active':''} onClick={()=>setType(key)}>{key==='all'?'全部':key==='water'?'接水账单':'积分明细'}</button>)}</div></div></div>
      {!items.length&&!loading?<Empty icon={History} title="暂无记录" text="接水消费和积分变化会在此按时间展示。"/>:<div className="ledger-list">{items.map(item=><article key={item.id}><div className={'ledger-icon '+item.kind}>{item.kind==='water'?<Droplets/>:<Sparkles/>}</div><div><b>{item.title}</b><small>{date(item.occurred_at)}{item.water_ml?` · 约 ${item.water_ml}ml`:''}{item.kind==='water'?billSummary(item.details?.bill):''}</small></div><strong className={item.score_change>0?'income':''}>{item.kind==='water'?money(item.amount_yuan):`${item.score_change>0?'+':''}${item.score_change} 积分`}</strong></article>)}</div>}
      {more&&<button className="ghost wide" disabled={loading} onClick={()=>load(page+1,true)}>{loading?<LoaderCircle className="spin"/>:<Plus/>}加载更多</button>}
    </section>
    <section className="card span-all account-security-card"><div><span className="eyebrow"><ShieldCheck/> 账户安全</span><h2>访问口令</h2><p>修改后当前登录状态会失效，需要使用新口令重新登录。</p></div><button className="ghost" onClick={()=>{setChangingCode(true);onChangingAccessCode(true)}}><KeyRound/>修改口令</button></section>
    <section className="card span-all logout-card"><div><span className="eyebrow">登录管理</span><h2>退出登录</h2><p>可只退出当前账号，或退出本机所有已登录账号。</p></div><button className="danger" onClick={onLogout}><LogOut/>退出登录</button></section>
    {exchangeOpen&&<ScoreExchange account={account} endpoint="/account/score-exchange" onClose={()=>setExchangeOpen(false)} onDone={async message=>{setExchangeOpen(false);notify(message);await load();await reloadDashboard(true)}}/>}
    {changingCode&&<AccessCodeChange onClose={()=>{setChangingCode(false);onChangingAccessCode(false)}} onDone={onAccessCodeChanged}/>}</div>
}

function Admin({onBack}:{onBack:()=>void}){
  const [ready,setReady]=useState<boolean|null>(null),[username,setUsername]=useState(''),[password,setPassword]=useState(''),[error,setError]=useState(''),[accounts,setAccounts]=useState<Account[]>([]),[editing,setEditing]=useState<Account|null>(null),[exchangeAccount,setExchangeAccount]=useState<Account|null>(null),[sms,setSms]=useState<SmsTarget|null>(null),[toast,setToast]=useState('')
  const [taskSettings,setTaskSettings]=useState<TaskSettings>({cron:'15 9 * * *',enabled:true,intervalSeconds:60}),[settingsDraft,setSettingsDraft]=useState<TaskSettings>({cron:'15 9 * * *',enabled:true,intervalSeconds:60}),[settingsBusy,setSettingsBusy]=useState(false),[batchBusy,setBatchBusy]=useState(false)
  const [taskRuns,setTaskRuns]=useState<AdminTaskRun[]>([]),[activeCount,setActiveCount]=useState(0),[openRun,setOpenRun]=useState<number|null>(null)
  const load=useCallback(async()=>{const x=await api<any>('/admin/accounts');setAccounts(x.items)},[])
  const [checking,setChecking]=useState<number|null>(null)
  const checkLogin=async(id:number)=>{
    setChecking(id)
    try{
      const result=await api<{message:string}>(`/admin/accounts/${id}/login-check`,{method:'POST'})
      await load();setToast(result.message)
    }catch(e){setToast((e as Error).message)}finally{setChecking(null)}
  }
  const loadTaskSettings=useCallback(async()=>{const x=await api<TaskSettings>('/admin/task-settings');const next={cron:x.cron||'15 9 * * *',enabled:x.enabled!==false,intervalSeconds:x.intervalSeconds||60};setTaskSettings(next);setSettingsDraft(next)},[])
  const loadTaskRuns=useCallback(async()=>{const x=await api<any>('/admin/tasks');setTaskRuns(x.items||[]);setActiveCount(Number(x.activeCount||0))},[])
  useEffect(()=>{void api('/admin/me').then(()=>setReady(true)).catch(()=>setReady(false))},[])
  useEffect(()=>{if(!ready)return;void load().catch(e=>setToast((e as Error).message));void loadTaskSettings().catch(e=>setToast((e as Error).message));void loadTaskRuns().catch(e=>setToast((e as Error).message))},[ready,load,loadTaskSettings,loadTaskRuns])
  useEffect(()=>{
    if(!ready)return
    const id=setInterval(()=>void loadTaskRuns().catch(e=>{
      if(e.status!==401)return
      setReady(false);setAccounts([]);setTaskRuns([]);setSms(null);setEditing(null);setExchangeAccount(null)
      setError('后台登录已失效，请重新登录')
    }),activeCount>0?2000:12000)
    return()=>clearInterval(id)
  },[ready,activeCount,loadTaskRuns])
  const login=async(e:React.FormEvent)=>{e.preventDefault();setError('');try{await api('/auth/admin',{method:'POST',body:JSON.stringify({username,password})});setPassword('');setReady(true)}catch(e){setError((e as Error).message)}}
  const exit=async()=>{try{await api('/admin/logout',{method:'POST'});onBack()}catch{setToast('退出后台失败，请检查网络后重试')}}
  if(ready===null)return <div className="splash"><div className="brand-mark"><Droplets/></div><LoaderCircle className="spin"/></div>
  if(!ready)return <main className="login-page"><button className="back-link" onClick={onBack}>← 返回用户端</button><section className="login-card admin-login"><div className="eyebrow"><UserRoundCog/> 管理后台</div><h2>管理员登录</h2><p className="muted">连续 5 次失败将进入安全冷却，请使用至少 9 位且不含常见弱口令的密码。</p><form onSubmit={login}><label>管理员账号<input value={username} onChange={e=>setUsername(e.target.value)} autoComplete="username" autoFocus/></label><label>管理员密码<PasswordField value={password} onChange={e=>setPassword(e.target.value)} autoComplete="current-password"/></label>{error&&<div className="inline-error"><CircleAlert size={16}/>{error}</div>}<button className="primary wide" disabled={!username||!password}><ShieldCheck/>进入后台</button></form></section></main>
  const save=async(data:any)=>{try{if(editing)await api('/admin/accounts/'+editing.id,{method:'PATCH',body:JSON.stringify(data)});else await api('/admin/accounts',{method:'POST',body:JSON.stringify(data)});setEditing(null);setToast('账号设置已保存');await load()}catch(e){setToast((e as Error).message)}}
  const remove=async(id:number)=>{if(!confirm('删除账号后设备、账单和任务记录都会删除，确定继续？'))return;try{await api('/admin/accounts/'+id,{method:'DELETE'});await load()}catch(e){setToast((e as Error).message)}}
  const run=async(id:number)=>{try{const x=await api('/admin/accounts/'+id+'/tasks',{method:'POST'});setToast(x.message);await loadTaskRuns()}catch(e){setToast((e as Error).message)}}
  const pauseTask=async(id:number)=>{try{const x=await api<any>('/admin/tasks/'+id+'/pause',{method:'POST'});setToast(x.message||'正在安全暂停');await loadTaskRuns()}catch(e){setToast((e as Error).message)}}
  const stopTask=async(id:number)=>{if(!confirm('强制停止会立即释放账号供登录和取水。已经送达上游但尚未返回的积分请求可能要等下次同步确认，确定继续？'))return;try{const x=await api<any>('/admin/tasks/'+id+'/stop',{method:'POST'});setToast(x.message||'任务已强制停止');await loadTaskRuns()}catch(e){setToast((e as Error).message)}}
  const verifyTask=async(id:number)=>{try{const x=await api<any>('/admin/tasks/'+id+'/retry',{method:'POST'});setToast(x.message);await loadTaskRuns()}catch(e){setToast((e as Error).message)}}
  const runAll=async()=>{setBatchBusy(true);try{const x=await api<any>('/admin/tasks/run-all',{method:'POST'});setToast(x.message||'已将所有可运行账号加入串行积分任务队列');await loadTaskRuns()}catch(e){setToast((e as Error).message)}finally{setBatchBusy(false)}}
  const saveTaskSettings=async()=>{setSettingsBusy(true);try{const x=await api<TaskSettings>('/admin/task-settings',{method:'PATCH',body:JSON.stringify(settingsDraft)});const next={cron:x.cron||settingsDraft.cron,enabled:x.enabled!==false,intervalSeconds:x.intervalSeconds||settingsDraft.intervalSeconds};setTaskSettings(next);setSettingsDraft(next);setToast('定时积分计划和任务间隔已保存')}catch(e){setToast((e as Error).message)}finally{setSettingsBusy(false)}}
  const resetAccessCode=async(account:Account)=>{if(!confirm(`确定将 ${account.name}（${account.phone}）的访问口令重置为 life798？\n\n现有登录状态会失效，用户可使用该默认口令重新登录且无需强制修改。`))return;try{const x=await api<any>('/admin/accounts/'+account.id+'/reset-access-code',{method:'POST'});setToast(x.message||'访问口令已重置为 life798');await load()}catch(e){setToast((e as Error).message)}}
  const releaseWater=async(id:number)=>{if(!confirm('仅当实体设备已经停止时才能释放。未匹配账单将保留为人工核对，确定继续？'))return;try{const x=await api<any>('/admin/accounts/'+id+'/water/release',{method:'POST'});setToast(x.message);await load()}catch(e){setToast((e as Error).message)}}
  return <div className="admin-shell"><header className="admin-top"><div className="side-brand"><div className="brand-mark small"><Droplets/></div><div><b>生活 798</b><small>管理控制台</small></div></div><button className="ghost" onClick={exit}><LogOut/>退出后台</button></header><main className="admin-main"><div className="admin-title"><div><span className="eyebrow">多账号自动化</span><h1>账号与授权</h1><p>集中管理登录状态、授权周期和定时积分任务。</p></div><div className="row"><button className="ghost" onClick={()=>setSms({})}><Smartphone/>短信验证账号</button><button className="primary" onClick={()=>setEditing({} as Account)}><Plus/>添加账号</button></div></div>
    <div className="admin-summary"><Metric icon={UserRoundCog} label="账号总数" value={String(accounts.length)} sub={`${accounts.filter(x=>x.enabled).length} 个已启用`}/><Metric icon={ShieldCheck} label="用水和积分均有效" value={String(accounts.filter(x=>x.userLoginState==='valid'&&x.appLoginState==='valid').length)} sub="一次登录，分别核验"/><Metric icon={Activity} label="自动任务" value={String(accounts.filter(x=>x.autoTasks).length)} sub={taskSettings.enabled?`计划 ${taskSettings.cron}`:'定时计划已暂停'}/></div>
    <section className="card admin-automation-card"><div className="automation-settings"><div><span className="eyebrow"><CalendarClock/> 定时计划</span><h2>积分任务调度</h2><p>已登录且启用的账号自动加入计划；所有账号逐一串行，遇到频控会冷却并自动续跑。</p></div><label className="switch-row"><span><b>启用定时任务</b><small>关闭后仍可手动批量运行</small></span><input type="checkbox" checked={settingsDraft.enabled} onChange={e=>setSettingsDraft({...settingsDraft,enabled:e.target.checked})}/></label><label>每日执行时间<input type="time" step="60" value={cronToTime(settingsDraft.cron)} onChange={e=>{if(e.target.value)setSettingsDraft({...settingsDraft,cron:timeToCron(e.target.value)})}}/><small className="field-hint">使用 Asia/Shanghai 时区，每天在所选时间运行一次。</small></label><label>全局积分任务间隔<select value={settingsDraft.intervalSeconds} onChange={e=>setSettingsDraft({...settingsDraft,intervalSeconds:Number(e.target.value)})}>{[...new Set([5,8,15,30,60,90,120,180,300,settingsDraft.intervalSeconds])].sort((a,b)=>a-b).map(seconds=><option key={seconds} value={seconds}>{seconds} 秒</option>)}</select><small className="field-hint">所有账号共用服务器出口并串行提交；较短间隔可能触发平台限流。限流保护仍会等待并恢复。</small></label><button className="ghost" disabled={settingsBusy||!settingsDraft.cron.trim()} onClick={saveTaskSettings}>{settingsBusy?<LoaderCircle className="spin"/>:<CircleCheck/>}{settingsBusy?'保存中':'保存任务设置'}</button></div><div className="automation-run"><div className="task-orb"><Sparkles/></div><h2>批量领取积分</h2><p>立即为所有符合条件的账号执行签到与积分任务，并在下方查看逐账号进度和核验结果。</p><button className="primary wide large" disabled={batchBusy} onClick={runAll}>{batchBusy?<LoaderCircle className="spin"/>:<Play/>}{batchBusy?'正在提交':'立即运行全部账号'}</button></div></section>
    <section className="card admin-table-card"><div className="section-head"><div><span className="eyebrow">账号池</span><h2>所有账号</h2></div><button className="icon-button" onClick={()=>void load().catch(e=>setToast((e as Error).message))}><RefreshCw/></button></div><div className="admin-table"><div className="table-head"><span>账号</span><span>登录状态</span><span>授权</span><span>积分</span><span>自动任务</span><span>操作</span></div>{accounts.map(a=><article key={a.id}><span><b>{a.name}</b><small>{a.phone}</small><small>{a.hasAccessCode?'访问口令已设置':'未设置访问口令'}</small>{a.pendingWater&&<small className="danger-text">取水账单待核验</small>}{a.pendingExchange&&<small className="danger-text">积分兑换待核验</small>}</span><span className="login-pills">
      <LoginStatusPill state={a.appLoginState} label="用水" compact/>
      <LoginStatusPill state={a.userLoginState} label="积分" compact/>
      <small className="login-actions">
        {(a.appLogin||a.userLogin)&&<button disabled={checking!==null} onClick={()=>void checkLogin(a.id)}>{checking===a.id?'核验中…':'核验状态'}</button>}
        <button disabled={checking===a.id} onClick={()=>setSms({phone:a.phone})}>短信验证</button>
      </small>
    </span><span><b>{a.authUntil>Date.now()?'有效':'已到期'}</b><small>{day(a.authUntil)}</small></span><span><b>{a.availableScore}</b><small>约 {money(a.availableScore/1000)}</small></span><span><b>{a.autoTasks?'已加入计划':'等待重新登录'}</b><small>{a.enabled?'账号启用':'账号禁用'}</small></span><span className="row actions"><button className="icon-button" title="立即运行该账号" onClick={()=>run(a.id)}><Play/></button><button className="icon-button" title={a.pendingExchange?'核验待处理的积分兑换':'兑换积分到钱包'} onClick={()=>setExchangeAccount(a)}><WalletCards/></button><button className="icon-button" title="重置为默认访问口令" onClick={()=>resetAccessCode(a)}><KeyRound/></button>{a.pendingWater&&<button className="icon-button danger-text" title="确认设备已停止并释放待核验作业" onClick={()=>releaseWater(a.id)}><CircleAlert/></button>}<button className="icon-button" title="编辑" onClick={()=>setEditing(a)}><Pencil/></button><button className="icon-button danger-text" title="删除" onClick={()=>remove(a.id)}><Trash2/></button></span></article>)}</div></section>
    <section className="card admin-task-runs"><div className="section-head"><div><span className="eyebrow">任务中心</span><h2>最近运行记录</h2><p>{activeCount>0?`${activeCount} 个账号正在执行，页面会自动刷新。`:'批量和单账号任务的进度、日志及积分核验结果。'}</p></div><button className="icon-button" onClick={()=>void loadTaskRuns().catch(e=>setToast((e as Error).message))}><RefreshCw className={activeCount>0?'spin':''}/></button></div>{!taskRuns.length?<Empty icon={History} title="暂无运行记录" text="定时任务或手动任务运行后会显示在这里。"/>:<div className="run-list">{taskRuns.map(run=><article key={run.id} className="run-item"><div className="run-summary"><button className="run-toggle" onClick={()=>setOpenRun(openRun===run.id?null:run.id)}><span className={'run-state '+run.status}>{run.status==='success'?<CircleCheck/>:run.status==='running'?<LoaderCircle className="spin"/>:run.status==='paused'?<Pause/>:run.status==='stopped'?<Square/>:<CircleAlert/>}</span><span><b>{run.accountName||run.accountPhone||'未知账号'} · {run.message||'积分任务'}</b><small>{date(run.started_at)} · {run.status==='running'?`${run.progress}%`:run.status==='success'?`已核对 +${run.gained} 积分`:run.status==='partial'?`部分完成 · 已核对 +${run.gained} 积分`:run.status==='skipped'?'平台要求实际观看，已跳过':run.status==='pending'?'待核验，请勿重复提交':run.status==='paused'?(run.canVerify?'已暂停，已发请求待核验':`已暂停 · 已核对 +${run.gained} 积分`):run.status==='stopped'?(run.canVerify?'已停止，已发请求待核验':'已强制停止，账号已释放'):'执行失败'}</small></span><ChevronRight className={openRun===run.id?'rotate':''}/></button><div className="run-actions">{run.status==='running'?<><button className="icon-button" title="安全暂停：等待已发请求返回" aria-label="安全暂停任务" disabled={!!run.pause_requested} onClick={()=>pauseTask(run.id)}>{run.pause_requested?<LoaderCircle className="spin"/>:<Pause/>}</button><button className="icon-button danger-text" title="强制停止并立即释放账号" aria-label="强制停止任务" onClick={()=>stopTask(run.id)}><Square/></button></>:!!run.canVerify&&<button className="ghost small-button" title="只读核验这笔积分，不重发领取请求" onClick={()=>verifyTask(run.id)}><RotateCcw/>仅核验，不重发</button>}</div></div>{openRun===run.id&&<div className="run-log">{run.log?.length?run.log.map((line,i)=><p key={i}>{line}</p>):<p>暂无详细日志</p>}</div>}</article>)}</div>}</section>
  </main>{editing&&<AccountEditor account={editing.id?editing:null} onClose={()=>setEditing(null)} onSave={save}/>} {exchangeAccount&&<ScoreExchange account={exchangeAccount} endpoint={`/admin/accounts/${exchangeAccount.id}/score-exchange`} releaseEndpoint={`/admin/accounts/${exchangeAccount.id}/score-exchange/release`} onClose={()=>setExchangeAccount(null)} onDone={async message=>{setExchangeAccount(null);setToast(message);await load()}}/>} {sms&&<SmsWizard initialPhone={sms.phone} onClose={()=>setSms(null)} onDone={()=>{setSms(null);setToast('短信验证完成。若仍待核验，请点击「核验状态」，无需再收短信。');void load().catch(()=>setToast('账号已验证，请刷新列表查看状态'))}}/>}{toast&&<Toast message={toast} onClose={()=>setToast('')}/>}</div>
}

function ScoreExchange({account,endpoint,releaseEndpoint,onClose,onDone}:{account:Account;endpoint:string;releaseEndpoint?:string;onClose:()=>void;onDone:(message:string)=>void|Promise<void>}){
  const api=useAccountApi()
  const storageKey=`life798:score-exchange:${account.id}`
  const createRequestId=()=>globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
  const [unitScore,setUnitScore]=useState<100|1000>(account.availableScore>=1000?1000:100),[quantity,setQuantity]=useState(1),[requestId,setRequestId]=useState(()=>sessionStorage.getItem(storageKey)||createRequestId()),[busy,setBusy]=useState(false),[error,setError]=useState(''),[reviewRequired,setReviewRequired]=useState(false)
  const [target,setTarget]=useState<{merchantId:string;name:string;source:'wallet'|'configured'}|null>(null),[targetLoading,setTargetLoading]=useState(true),[targetError,setTargetError]=useState(''),[targetAttempt,setTargetAttempt]=useState(0)
  const score=unitScore*quantity,maxQuantity=Math.max(1,Math.floor(account.availableScore/unitScore))
  useEffect(()=>{sessionStorage.setItem(storageKey,requestId)},[requestId,storageKey])
  useEffect(()=>{
    let active=true
    setTarget(null);setTargetError('')
    if(account.pendingExchange){setTargetLoading(false);return}
    setTargetLoading(true)
    void api<{target:NonNullable<typeof target>}>(`${endpoint}/target`).then(result=>{if(active)setTarget(result.target)}).catch(e=>{if(active)setTargetError((e as Error).message)}).finally(()=>{if(active)setTargetLoading(false)})
    return()=>{active=false}
  },[account.id,account.pendingExchange,api,endpoint,targetAttempt])
  const clearIntent=()=>{sessionStorage.removeItem(storageKey);setRequestId(createRequestId())}
  const submit=async()=>{
    if(!account.pendingExchange&&(!target||targetLoading||!confirm(`确定把 ${score} 积分兑换到 ${account.name} 在「${target.name}」的钱包吗？兑换成功后不可撤销。`)))return
    setBusy(true);setError('');setReviewRequired(false)
    try{
      const intent=account.pendingExchange?{reconcileOnly:true}:{confirmNew:true,merchantId:target!.merchantId}
      const result=await api<any>(endpoint,{method:'POST',body:JSON.stringify({score,requestId,...intent})})
      if(result.pending||result.ok!==true){setError(result.message||'兑换已受理，正在等待官方账单核验，请勿重复兑换');setReviewRequired(true);return}
      sessionStorage.removeItem(storageKey);await onDone(result.message||`${score} 积分已兑换到钱包`)
    }catch(e){
      const problem=e as Error&{code?:string}
      if(problem.code==='EXCHANGE_STATE_CHANGED'){sessionStorage.removeItem(storageKey);await onDone(problem.message);return}
      setError(problem.message);setReviewRequired(problem.code==='EXCHANGE_REVIEW_REQUIRED'||problem.code==='EXCHANGE_PENDING')
      if(problem.code==='EXCHANGE_REJECTED')clearIntent()
      if(problem.code==='EXCHANGE_TARGET_CHANGED'||problem.code==='EXCHANGE_TARGET_UNAVAILABLE'){clearIntent();setTarget(null);setTargetAttempt(value=>value+1)}
    }finally{setBusy(false)}
  }
  const release=async()=>{if(!releaseEndpoint||!confirm('只有在官方账单与积分记录中确认上一笔没有成功、没有扣分时才能解除。错误解除后再次兑换可能重复扣分，确定继续吗？'))return;setBusy(true);setError('');try{const result=await api<any>(releaseEndpoint,{method:'POST',body:JSON.stringify({confirmNoOfficialRecord:true})});await onDone(result.message)}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  return <div className="modal-backdrop"><section className="modal score-exchange-modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow"><WalletCards/> 钱包兑换</span><h2>积分兑换至钱包</h2><p className="muted">{account.name} · 可用 {account.availableScore} 积分 · 兑换后按 1000:1 增加钱包余额。</p>
    {!account.pendingExchange&&<div aria-live="polite">
      {targetLoading?<p className="muted">正在核对兑换商家…</p>:target&&<p>兑换到账：<b>{account.name} · {target.name}</b>{target.source==='configured'&&<small className="muted"> · 当前尚无钱包，将向该商家提交兑换，以官方到账结果为准。</small>}</p>}
      {targetError&&<><div className="inline-error"><CircleAlert/>{targetError}</div><button disabled={busy||targetLoading} onClick={()=>setTargetAttempt(value=>value+1)}>重新查询兑换商家</button></>}
    </div>}
    <div className="exchange-tiers">{([100,1000] as const).map(value=><button key={value} className={unitScore===value?'active':''} disabled={busy||account.pendingExchange||account.availableScore<value} onClick={()=>{setUnitScore(value);setQuantity(1)}}><b>{value}</b><span>积分 / 份</span><small>≈ {money(value/1000)}</small></button>)}</div><label className="exchange-quantity">兑换份数<input type="number" inputMode="numeric" min="1" max={maxQuantity} value={quantity} disabled={busy||account.pendingExchange} onChange={e=>setQuantity(Math.max(1,Math.min(maxQuantity,Math.trunc(Number(e.target.value)||1))))}/><small>本次合计 {score} 积分，预计进入钱包 {money(score/1000)}</small></label><p className="risk"><CircleAlert/>{account.pendingExchange?'上一笔兑换仍在核验中，本次操作只会核验原记录，不会再次扣分。':'与最新版客户端一致：选择 100 / 1000 基础档位并填写份数；例如 100 × 3 会在一次请求中兑换 300 积分。只有官方账单状态为已完成才判定成功。'}</p>{error&&<div className="inline-error"><CircleAlert/>{error}</div>}{reviewRequired&&(releaseEndpoint?<button className="danger wide" disabled={busy} onClick={release}><CircleAlert/>已核对官方无扣分，解除兑换锁</button>:<p className="risk"><CircleAlert/>结果不确定时系统会锁定重复兑换，请联系管理员核对官方记录。</p>)}<button className="primary wide" disabled={busy||(!account.pendingExchange&&(!target||targetLoading||account.availableScore<score))} onClick={submit}>{busy?<LoaderCircle className="spin"/>:<WalletCards/>}{busy?'正在兑换并核验':account.pendingExchange?'核验上一笔兑换':`确认兑换 ${score} 积分`}</button></section></div>
}

function AccountEditor({account,onClose,onSave}:{account:Account|null;onClose:()=>void;onSave:(v:any)=>void}){
  const [phone,setPhone]=useState(account?.phone||''),[name,setName]=useState(account?.name||''),[days,setDays]=useState(account?'':'30'),[enabled,setEnabled]=useState(account?.enabled??true)
  const daysNumber=days===''?null:Number(days),daysValid=daysNumber===null?!!account:Number.isInteger(daysNumber)&&daysNumber>=1&&daysNumber<=3650
  const save=()=>{const payload:any={phone,name,enabled};if(daysNumber!==null)payload.days=daysNumber;onSave(payload)}
  const disabled=(!account&&phone.length!==11)||!daysValid
  return <div className="modal-backdrop"><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">账号设置</span><h2>{account?'编辑账号':'添加账号'}</h2>{!account&&<><label>手机号<input value={phone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))}/></label><div className="default-code-notice"><KeyRound/><span><b>初始口令：life798</b><small>用户可直接登录并长期使用，也可以在账单页主动修改。</small></span></div></>}<label>显示名称<input value={name} onChange={e=>setName(e.target.value)} placeholder="例如：宿舍 1 号"/></label><label>{account?'续期天数（留空不变）':'授权天数'}<input type="number" min="1" max="3650" value={days} onChange={e=>setDays(e.target.value)} placeholder={account?'不修改当前到期时间':'30'}/></label><label className="switch-row"><span><b>启用账号</b><small>允许登录用户端；启用且已完成上游登录后会自动加入积分计划</small></span><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/></label>{account&&<p className="helper"><KeyRound/>用户可以继续使用当前口令；需要恢复默认口令时，可在账号列表点击钥匙按钮。</p>}<button className="primary wide" disabled={disabled} onClick={save}><CircleCheck/>保存设置</button></section></div>
}

function SmsWizard({initialPhone='',onClose,onDone}:{initialPhone?:string;onClose:()=>void;onDone:()=>void}){
  const platform='unified'
  const [step,setStep]=useState(1),[phone,setPhone]=useState(initialPhone),[graph,setGraph]=useState(''),[sms,setSms]=useState(''),[challengeId,setChallengeId]=useState(''),[days,setDays]=useState(''),[captcha,setCaptcha]=useState<{key:string;image:string;loginVersion?:string|null}|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const [loadingImage,setLoadingImage]=useState(false)
  const refresh=useCallback(async()=>{
    setGraph('');setCaptcha(null);setLoadingImage(true)
    try{setCaptcha(await api('/admin/captcha'))}
    catch(e){setError((e as Error).message)}
    finally{setLoadingImage(false)}
  },[])
  useEffect(()=>{void refresh()},[refresh])
  const send=async()=>{
    if(!captcha||busy||loadingImage)return
    setBusy(true);setError('')
    try{
      const response=await api<{challengeId:string}>('/admin/sms',{method:'POST',body:JSON.stringify({phone,graphCode:graph.trim(),key:captcha.key,platform})})
      setChallengeId(response.challengeId);setStep(2)
    }catch(e){
      setError((e as Error).message)
      if(!String((e as {code?:string}).code).startsWith('UPSTREAM_'))await refresh()
    }finally{setBusy(false)}
  }
  const daysNumber=days===''?null:Number(days),daysValid=daysNumber===null||Number.isInteger(daysNumber)&&daysNumber>=1&&daysNumber<=3650
  const verify=async()=>{
    if(!challengeId||busy)return
    setBusy(true);setError('')
    try{
      await api('/admin/verify',{method:'POST',body:JSON.stringify({phone,smsCode:sms,platform,challengeId,...(daysNumber!==null?{days:daysNumber}:{})})})
      onDone()
    }catch(e){
      // The server consumes a challenge before verification. Never resend it.
      setError((e as Error).message);setSms('');setChallengeId('');setStep(1);setGraph('');setCaptcha(null)
    }finally{setBusy(false)}
  }
  return <div className="modal-backdrop"><section className="modal"><button className="modal-close" onClick={onClose}><X/></button><span className="eyebrow">用水与积分{captcha?.loginVersion?` · 登录版本 ${captcha.loginVersion}`:captcha?.loginVersion===null?' · 演示模式':''}</span>
    <h2>{step===1?'发送短信验证码':'验证并保存账号'}</h2>
    <p className="muted">每个手机号只需验证一次。验证成功后将替换该账号的旧登录，分别核验用水和积分。只想查看是否过期？请返回账号列表点击「核验状态」。</p>
    {step===1?<>
      <label>手机号<input value={phone} readOnly={busy||!!initialPhone} onChange={e=>setPhone(e.target.value.replace(/\D/g,'').slice(0,11))}/>{initialPhone&&<small className="field-hint">正在重新认证该账号，手机号已锁定。</small>}</label>
      <label>图形验证码<div className="captcha-row">
        <input disabled={busy||!captcha} value={graph} onChange={e=>setGraph(e.target.value)}/>
        <button disabled={busy||loadingImage} onClick={()=>{setError('');void refresh()}} aria-label="刷新图形验证码">{captcha?<img alt="图形验证码" src={captcha.image}/>:loadingImage?'加载中':'重新获取'}</button>
      </div></label>
      <button className="primary wide" disabled={busy||!captcha||phone.length!==11||!graph.trim()} onClick={send}>{busy?<LoaderCircle className="spin"/>:<Bell/>}发送短信验证码</button></>:<><label>短信验证码<input inputMode="numeric" value={sms} onChange={e=>setSms(e.target.value.replace(/\D/g,''))}/></label><div className="default-code-notice"><KeyRound/><span><b>新账号初始口令：life798</b><small>默认口令可长期使用；已有账号的访问口令保持不变。</small></span></div><label>续期天数（可选）<input type="number" min="1" max="3650" value={days} onChange={e=>setDays(e.target.value)} placeholder="已有账号留空不变；新账号留空为 30 天"/></label><button className="primary wide" disabled={busy||sms.length<4||!challengeId||!daysValid} onClick={verify}>{busy?<LoaderCircle className="spin"/>:<BadgeCheck/>}完成验证</button></>}{error&&<div className="inline-error"><CircleAlert/>{error}</div>}</section></div>
}

if('serviceWorker'in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}))
createRoot(document.getElementById('root')!).render(<React.StrictMode><App/></React.StrictMode>)
