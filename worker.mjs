// 客户自有版 1.3 网页回执 | 独立 Worker + D1 | 不依赖作者服务器
const enc=new TextEncoder()
async function hash(s){
 const bytes=await crypto.subtle.digest('SHA-256',enc.encode(s))
 return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('')
}
const json=(o,status=200,h={})=>Response.json(o,{status,headers:{'Cache-Control':'no-store',...h}})
function check(ok,msg='请求不合法',status=400){if(!ok)throw Object.assign(new Error(msg),{status})}
const source=s=>/^[a-zA-Z0-9_-]{1,48}$/.test(s||'')?s:'direct'
const maxFile=3500000
async function handle(req,e){
 const url=new URL(req.url), path=url.pathname
 const sql=(q,...args)=>e.DB.prepare(q).bind(...args)
 const one=(...a)=>sql(...a).first(), run=(...a)=>sql(...a).run()
 const network=fetch
 const base='https://api.telegram.org/bot'+e.TOKEN+'/'
 const staff=e.STAFF.split(',').map(v=>v.trim()).filter(v=>/^\d+$/.test(v))
 const label=id=>!staff.includes(String(id))?'客服团队':'客服 '+String(staff.indexOf(String(id))+1).padStart(2,'0')
 const welcome=e.WELCOME||'你好，请描述你的问题。'
 const now=()=>Date.now()
 async function tg(method,data){
   const multipart=data instanceof FormData
   const r=await network(base+method,{method:'POST',redirect:'manual',headers:multipart?{}:{'Content-Type':'application/json'},body:multipart?data:JSON.stringify(data),signal:AbortSignal.timeout(12000)})
   const out=await r.json()
   if(!out.ok)throw Object.assign(new Error('Telegram '+method+' '+r.status),{tgCode:out.error_code})
   return out.result
 }
 async function limit(key,max,ms=60000){
   const slot=Math.floor(now()/ms)
   const l=await one('INSERT INTO limits VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n',key+':'+slot,(slot+1)*ms)
   if(l.n===1)await run('DELETE FROM limits WHERE expires<?',now())
   check(l.n<=max,'操作太快，请稍后再试',429)
 }
 const group=(thread,text,extra={})=>tg('sendMessage',{chat_id:e.GROUP,message_thread_id:thread,text,...extra})
 const tracked=id=>one('SELECT note,queued FROM followups WHERE chat=?',id)
 const controls=on=>({reply_markup:{inline_keyboard:[[
   on?{text:'⭐ 已跟进 · 管理',callback_data:'manage'}:{text:'☆ 加入跟进',callback_data:'follow'},
   {text:'跟进名单',callback_data:'list:0'}]]}})
 const manage={reply_markup:{inline_keyboard:[[
   {text:'本轮已联系，排到末尾',callback_data:'next'},{text:'移出跟进',callback_data:'unfollow'}],
   [{text:'查看跟进名单',callback_data:'list:0'}]]}}
 async function showList(thread,page){
   const total=(await one('SELECT COUNT(*) AS n FROM followups')).n
   page=Math.min(page,Math.max(0,Math.ceil(total/8)-1))
   const rows=(await sql('SELECT c.id,c.source,c.thread,substr(c.visitor,1,1) AS kind,f.note FROM followups f JOIN chats c ON c.id=f.chat ORDER BY f.queued,f.chat LIMIT 8 OFFSET ?',page*8).all()).results
   const links=rows.map((r,i)=>[{
     text:(page*8+i+1)+' · '+(r.kind==='t'?'电报':'网页')+' #'+r.id+' · '+(r.note||r.source).slice(0,30),
     url:'https://t.me/c/'+String(-BigInt(e.GROUP)-1000000000000n)+'/'+r.thread
   }])
   const nav=[]
   if(page)nav.push({text:'上一页',callback_data:'list:'+(page-1)})
   nav.push({text:'刷新',callback_data:'list:'+page})
   if(total>(page+1)*8)nav.push({text:'下一页',callback_data:'list:'+(page+1)})
   links.push(nav)
   return group(thread,total?'⭐ 团队跟进名单 · '+total+' 人 · 第 '+(page+1)+' 页\n点击客户进入话题，发送 /status 管理跟进。':'跟进名单为空。在客户话题内发送 /follow 加入。',{reply_markup:{inline_keyboard:links}})
 }
 const chatFor=v=>one('SELECT * FROM chats WHERE visitor=?',v)
 const log=(c,n,role,body,photo)=>run('INSERT OR IGNORE INTO messages(chat,nonce,role,body,photo,ts) VALUES(?,?,?,?,?,?)',c.id,n,role,body,photo||null,now())
 const duplicate=(c,n)=>one('SELECT id FROM messages WHERE chat=? AND nonce=?',c.id,n)
 const replyKey=id=>'reply:'+e.GROUP+':'+id
 const remember=async(c,msg)=>{
   if(Number.isSafeInteger(msg?.message_id)&&msg.message_id>0)
     await run('INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)',replyKey(msg.message_id),String(c.id))
 }
 async function incoming(v,src,n,body,image,ip,privateMsg){
   let c=await one(`SELECT chats.*, EXISTS(SELECT 1 FROM messages WHERE chat=chats.id AND nonce=?) AS seen,
     EXISTS(SELECT 1 FROM followups WHERE chat=chats.id) AS followed FROM chats WHERE visitor=?`,n,v)
   const known=c
   if(!c){
     if(ip)await limit('create'+ip,5,3600000)
     await run('INSERT OR IGNORE INTO chats(visitor,source) VALUES(?,?)',v,source(src))
     c=await chatFor(v)
   }
   check(c.state!=='blocked','当前会话不可用',403)
   if(known?known.seen:await duplicate(c,n))return
   if(!c.thread){
     const lock=await one('UPDATE chats SET lease=? WHERE id=? AND thread IS NULL AND lease<? RETURNING id',now()+30000,c.id,now())
     check(lock,'正在创建会话，请稍后重试',409)
     try{
       const topic=await tg('createForumTopic',{chat_id:e.GROUP,name:(ip?'网页':'电报')+' #'+c.id+' · '+c.source})
       c=await one('UPDATE chats SET thread=?,lease=0 WHERE id=? RETURNING *',topic.message_thread_id,c.id)
     }catch(err){await run('UPDATE chats SET lease=0 WHERE id=?',c.id);throw err}
   }
   if(c.state==='closed')c=await one("UPDATE chats SET state='wait',owner=NULL WHERE id=? AND state='closed' RETURNING *",c.id)||await chatFor(v)
   const f=known?known.followed:await tracked(c.id)
   const head=(ip?'网页':'电报')+'访客 #'+c.id+' · '+c.source+(f?' · ⭐ 跟进中':'')+'\n'
   if(privateMsg){
     const m=privateMsg, user=m.from
     const name=[user.first_name,user.last_name].filter(Boolean).join(' ').replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,150)||'电报用户'
     const username=/^[a-zA-Z0-9_]{1,32}$/.test(user.username||'')?user.username:''
     const key='profile29:'+e.GROUP+':'+c.id
     const profile=JSON.stringify([name,username])
     const changed=(await one('SELECT v FROM settings WHERE k=?',key))?.v!==profile
     if(changed||m.forward_origin){
       const buttons=[...controls(!!f).reply_markup.inline_keyboard]
       if(username)buttons.unshift([{text:'查看咨询人 @'+username,url:'https://t.me/'+username}])
       await group(c.thread,head+'咨询人 · '+name+(username?'  @'+username:'')+'\n'+
         (m.forward_origin?'客户转来了其他消息，转发署名可能是原作者。\n':'')+
         '回复下方客户原消息即可发给客户。普通发言仅群内可见。',{reply_markup:{inline_keyboard:buttons}})
       if(changed)await run('INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)',key,profile)
     }
     let sent
     try{
       sent=await tg('forwardMessage',{chat_id:e.GROUP,message_thread_id:c.thread,from_chat_id:m.chat.id,message_id:m.message_id})
     }catch(err){
       if(err.tgCode!==400)throw err
       await tg('sendMessage',{chat_id:m.chat.id,text:'这条消息无法转发给客服，请重新输入文字或发送可转发的图片。'})
       return
     }
     await remember(c,sent)
     await log(c,n,'访客',body,image)
     return
   }
   let fid=null,sentWeb
   if(image){
     const form=new FormData()
     for(const [key,val] of Object.entries({chat_id:e.GROUP,message_thread_id:c.thread,caption:head+body,reply_markup:JSON.stringify(controls(!!f).reply_markup)}))form.set(key,String(val))
     if(typeof image==='string')form.set('photo',image)
     else form.set('photo',image,'screen.jpg')
     const result=await tg('sendPhoto',form)
     sentWeb=result
     fid=result.photo.at(-1).file_id
   }else sentWeb=await group(c.thread,head+body,controls(!!f))
   const writes=[sql("INSERT OR IGNORE INTO messages(chat,nonce,role,body,photo,ts) VALUES(?,?,?,?,?,?)",c.id,n,'访客',body,fid,now())]
   if(Number.isSafeInteger(sentWeb.message_id)&&sentWeb.message_id>0)
     writes.push(sql("INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)",replyKey(sentWeb.message_id),String(c.id)))
   await e.DB.batch(writes)
 }
 async function webhook(u){
   const cb=u.callback_query,m=cb?.message||u.message
   if(!m)return
   const actor=String((cb||m).from?.id),cid=String(m.chat.id),thread=m.message_thread_id
   const raw=(m.text||m.caption||'').trim()
   const pic=m.photo?.at(-1)
   const nonce='tg'+u.update_id
   if(m.chat.type==='private'&&!cb){
     const tell=text=>tg('sendMessage',{chat_id:cid,text})
     if(/^\/start(?: |$)/.test(raw)){
       await run('INSERT OR IGNORE INTO settings VALUES(?,?)','src'+cid,source(raw.split(' ')[1]))
       return tell(welcome+'\n消息将转发至内部客服群，客服可见你的昵称及公开用户名。\n请勿发送验证码、密码或助记词。')
     }
     if(!m.from||String(m.from.id)!==cid||m.from.is_bot)return
     if(m.has_protected_content)return tell('该消息受保护，无法转发。请另发可分享的内容。')
     if(!m.text&&!pic&&!m.sticker&&!m.voice&&!m.video&&!m.animation&&!m.video_note&&!m.document&&!m.audio)
       return tell('请发送文字、照片、贴纸、语音、视频或文件。')
     try{
       await limit('tg'+cid,15)
       const src=(await one('SELECT v FROM settings WHERE k=?','src'+cid))?.v
       await incoming('t'+cid,src||'telegram',nonce,raw,pic?.file_id,null,m)
     }catch(err){if(err.status)return tell(err.message);throw err}
     return
   }
   if(cid!==e.GROUP)return
   const notify=text=>cb?tg('answerCallbackQuery',{callback_query_id:cb.id,text}).catch(()=>{}):group(thread,text)
   if(!cb&&(m.forward_origin||m.via_bot||m.is_automatic_forward))return
   const probe=!cb&&/^\/check(?:@\w+)?$/.test(raw)
   const explicit=!cb&&/^\/send(?:@\w+)?(?:\s|$)/.test(raw)
   const ref=!cb&&m.reply_to_message
   const quoted=!!(ref&&thread&&!raw.startsWith('/')&&Number.isSafeInteger(ref.message_id)&&ref.message_id!==thread)
   if(!cb&&m.sender_chat){
     if(probe||explicit||quoted)return notify('未发送。请关闭管理员「保持匿名」，切换为个人账号，再发 /check。')
     return
   }
   if((cb||m).from?.is_bot||!/^\d+$/.test(actor))return
   const listed=staff.includes(actor)
   if(!listed){
     if(cb)return notify('此按钮仅限配置的客服。管理员可直接回复客户。')
     if(!probe&&!explicit&&!quoted)return
     if(quoted&&!probe&&!explicit){
       const dest=await one('SELECT v FROM settings WHERE k=?',replyKey(ref.message_id))
       if(!dest)return
     }
     let member
     try{member=await tg('getChatMember',{chat_id:e.GROUP,user_id:Number(actor)})}
     catch{return notify('未发送。暂时无法核验群管理员身份，请确认机器人仍为管理员，稍后再发 /check。')}
     if(String(member?.user?.id)!==actor||member.user.is_bot||!['creator','administrator'].includes(member.status))
       return notify('无回复权限。请使用本群管理员个人账号，或联系主管加入客服名单。')
   }
   if(probe)return notify('自有版 1.3 网页回执 · '+(listed?'已配置客服':'已确认群管理员')+'，可以回复客户。进入客户话题，引用客户消息或发 /send 加正文。')
   if(explicit&&!thread)return notify('未发送。请进入对应客户的话题后再用 /send。')
   if(!cb&&/^\/help(?:@\w+)?$/.test(raw))return group(thread,'直接回复客户消息或发 /send 正文。普通聊天仅群内可见。\n/check 检查权限\n/online 上线  /offline 留言模式\n/follow 备注  /list 名单  /status 状态  /next 排到末尾  /unfollow 移出\n/block 屏蔽  /unblock 解封（仅主管）')
   if(cb&&/^list:\d{1,8}$/.test(cb.data||'')){
     await notify('已刷新名单')
     return showList(thread,Number(cb.data.slice(5)))
   }
   if(!cb&&/^\/list(?:@\w+)?$/.test(raw))return showList(thread,0)
   if(!cb&&['/online','/offline'].includes(raw)){
     await run("INSERT OR REPLACE INTO settings VALUES('online',?)",raw==='/online'?'1':'0')
     return group(thread,raw==='/online'?'网页已显示在线':'网页已切换为留言模式')
   }
   if(!thread)return
   let c=await one('SELECT * FROM chats WHERE thread=?',thread)
   if(!c){if(explicit)return notify('未发送。请选择机器人创建的客户话题。');return}
   let cmd=cb?cb.data:raw.split(/\s/)[0].replace(/^\//,'').split('@')[0]
   if(!cb&&!raw.startsWith('/')){
     const ref=m.reply_to_message
     if(!ref||!Number.isSafeInteger(ref.message_id)||ref.message_id===thread)return
     if(ref.chat&&String(ref.chat.id)!==cid)return
     if(ref.message_thread_id&&ref.message_thread_id!==thread)return
     const target=await one('SELECT v FROM settings WHERE k=?',replyKey(ref.message_id))
     if(target?.v!==String(c.id)){
       if(ref.from?.is_bot)return notify('未发送。引用的不是可回复的客户消息。请核对话题，再用 /send 加正文。')
       return
     }
     if(!m.text&&!pic)return notify('未发送。请用文字或照片回复客户。')
     cmd='send'
   }
   if(!listed&&cmd!=='send')return
   if(cmd==='status'||cmd==='manage'||cmd==='follow'||cmd==='next'||cmd==='unfollow'){
     let info
     if(cmd==='follow'){
       if(c.state==='blocked')return notify('该会话已屏蔽')
       const note=cb?'':raw.replace(/^\/follow(?:@\w+)?(?:\s+|$)/,'').replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim()
       if(note.length>80)return notify('备注最多 80 个字符，请缩短。')
       await run("INSERT INTO followups(chat,note,queued) VALUES(?,?,?) ON CONFLICT(chat) DO UPDATE SET note=CASE WHEN excluded.note='' THEN followups.note ELSE excluded.note END",c.id,note,now())
       info='已加入跟进'
     }else if(cmd==='unfollow'){
       await run('DELETE FROM followups WHERE chat=?',c.id)
       info='已移出跟进，仍可继续聊天'
     }else if(cmd==='next'){
       const moved=await one('UPDATE followups SET queued=? WHERE chat=? RETURNING chat',now(),c.id)
       info=moved?'已排到跟进名单末尾':'尚未加入跟进'
     }
     const f=await tracked(c.id)
     if(cb)await notify(info||'跟进状态')
     const state=c.state==='blocked'?'已屏蔽':f?'⭐ 跟进中':'未加入跟进'
     return group(thread,'#'+c.id+' · '+c.source+' · '+(info||state)+(f?'\n备注：'+(f.note||'暂无')+'\n发送 /follow 加空格和备注可更新。':''),f?manage:controls(false))
   }
   if(cmd==='block'||cmd==='unblock'){
     if(actor!==staff[0])return notify('仅主管可操作')
     if(cmd==='block'){
       await run("UPDATE chats SET state='blocked',owner=NULL WHERE id=?",c.id)
       await run('DELETE FROM followups WHERE chat=?',c.id)
     }else await run("UPDATE chats SET state='wait',owner=NULL WHERE id=? AND state='blocked'",c.id)
     return notify(cmd==='block'?'已屏蔽并移出跟进':'已解除屏蔽')
   }
   if(cmd!=='send'||cb)return
   if(c.state==='blocked')return notify('会话已屏蔽，消息未发送。')
   const body=raw.replace(/^\/send(?:@\w+)?(?:\s+|$)/,'').trim()
   if((!body&&!pic)||pic?.file_size>maxFile||body.length>(pic?850:3000))return notify('用法 /send 内容，或发送照片并将 /send 写在说明开头。文字最多 3000 字，照片 3.5 MB，说明 850 字。')
   if(await duplicate(c,nonce))return
   if(c.state!=='active'||c.owner)await run("UPDATE chats SET owner=NULL,state='active' WHERE id=? AND state!='blocked'",c.id)
   if(c.visitor.startsWith('t')){
     const chat_id=c.visitor.slice(1)
     try{await (pic?tg('sendPhoto',{chat_id,photo:pic.file_id,caption:body}):tg('sendMessage',{chat_id,text:body}))}
     catch{return notify('电报私聊投递未确认，请检查访客是否已停用机器人。')}
   }
   const role=label(actor)
   if(c.visitor.startsWith('t')){
     await log(c,nonce,role,body,pic?.file_id)
     return group(thread,role+' · 已发至电报私聊')
   }
   // Store only pending receipts, scoped to the conversation.
   const key='webread:'+c.id+':'+nonce
   await e.DB.batch([
     sql("INSERT INTO settings(k,v) VALUES(?,'pending')",key),
     sql("INSERT INTO messages(chat,nonce,role,body,photo,ts) VALUES(?,?,?,?,?,?)",c.id,nonce,role,body,pic?.file_id||null,now())
   ])
   const status=await group(thread,role+' · 已写入网页会话，未确认已读')
   await run('UPDATE settings SET v=? WHERE k=?',String(status.message_id),key)
 }
 

 if(path==='/hook'){
   check(req.method==='POST'&&e.SECRET&&req.headers.get('X-Telegram-Bot-Api-Secret-Token')===e.SECRET,'拒绝访问',403)
   const u=await req.json()
   check(Number.isSafeInteger(u.update_id))
   const k='u'+u.update_id
   const locked=await one('INSERT OR IGNORE INTO limits VALUES(?,1,?) RETURNING n',k,now()+172800000)
   if(locked)try{await webhook(u)}catch(err){await run('DELETE FROM limits WHERE k=?',k);throw err}
   return json({ok:true})
 }

 const token=req.headers.get('cookie')?.match(/(?:^|; *)afei=([a-f0-9-]{36})(?:;|$)/)?.[1]
 if(!token){
   check(path==='/api/chat','请先刷新网页',401)
   return json({init:true},200,{'Set-Cookie':'afei='+crypto.randomUUID()+'; HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000'+(url.protocol==='https:'?'; Secure':'')})
 }
 const v='w'+await hash(token)
 if(path==='/api/chat'&&req.method==='GET'){
   const after=Number(url.searchParams.get('after')||0)
   check(Number.isSafeInteger(after)&&after>=0)
   const [info,rows,online]=await e.DB.batch([
     sql("SELECT id,state FROM chats WHERE visitor=?",v),
     sql(`SELECT id,role,body,photo IS NOT NULL AS image,ts,
       CASE WHEN role='访客' THEN nonce END AS clientId,
       EXISTS(SELECT 1 FROM settings WHERE k='webread:'||messages.chat||':'||messages.nonce) AS awaiting
       FROM messages WHERE chat=(SELECT id FROM chats WHERE visitor=?) AND id>? ORDER BY id LIMIT 60`,v,after),
     e.DB.prepare("SELECT v FROM settings WHERE k='online'")
   ])
   const c=info.results[0]
   return json({welcome,brand:e.BRAND||'在线客服',online:online.results[0]?.v==='1',id:c?.id,state:c?.state==='closed'?'wait':c?.state,messages:rows.results})
 }
 const c=path==='/api/send'?null:await chatFor(v)
 if(path==='/api/read'){
   check(req.method==='POST'&&req.headers.get('Origin')===url.origin&&c,'拒绝访问',403)
   const {ids}=await req.json()
   check(Array.isArray(ids)&&ids.length>0&&ids.length<=8&&ids.every(i=>Number.isSafeInteger(i)&&i>0))
   const rows=(await sql(`SELECT m.id,m.role,s.k,s.v FROM messages m JOIN settings s
     ON s.k='webread:'||m.chat||':'||m.nonce WHERE m.chat=? AND m.role!='访客'
     AND m.id IN (${ids.map(()=>'?').join(',')})`,c.id,...ids).all()).results
   const retry=[]
   for(const r of rows){
     if(r.v==='pending'){retry.push(r.id);continue}
     const time=new Date(now()+28800000).toISOString().slice(11,16)
     try{
       await tg('editMessageText',{chat_id:e.GROUP,message_id:Number(r.v),text:r.role+' · ✓✓ 网页客户已读 '+time+'（北京时间）'})
     }catch(err){
       if(err.tgCode!==400){retry.push(r.id);continue}
     }
     await run('DELETE FROM settings WHERE k=? AND v=?',r.k,r.v)
   }
   return json({retry})
 }
 if(path==='/api/photo'&&req.method==='GET'){
   const p=c&&await one('SELECT photo FROM messages WHERE chat=? AND id=?',c.id,url.searchParams.get('id'))
   check(p?.photo,'图片不存在',404)
   const f=await tg('getFile',{file_id:p.photo})
   const r=await network('https://api.telegram.org/file/bot'+e.TOKEN+'/'+f.file_path)
   check(r.ok,'图片暂不可用',502)
   return new Response(r.body,{headers:{'Content-Type':'image/jpeg','Cache-Control':'private,no-store','X-Content-Type-Options':'nosniff'}})
 }
 check(path==='/api/send'&&req.method==='POST','路径无效',404)
 check(req.headers.get('origin')===url.origin&&req.headers.get('X-Desk')==='1','来源错误',403)
 const ip=await hash(req.headers.get('CF-Connecting-IP')||'localhost')
 const slot=Math.floor(now()/60000)
 const count=k=>sql('INSERT INTO limits VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n',k+':'+slot,(slot+1)*60000)
 const [byIp,bySession]=await e.DB.batch([count(ip),count(v)])
 if(byIp.results[0].n===1)await run('DELETE FROM limits WHERE expires<?',now())
 check(byIp.results[0].n<=30&&bySession.results[0].n<=12,'操作太快，请稍后再试',429)
 check(Number(req.headers.get('content-length')||0)<maxFile+20000,'文件过大',413)
 check(req.headers.get('content-type')?.startsWith('multipart/form-data')&&req.body)
 const reader=req.body.getReader(),chunks=[]
 let size=0
 for(;;){
   const {done,value}=await reader.read()
   if(done)break
   size+=value.byteLength
   if(size>maxFile+20000){await reader.cancel();check(false,'文件过大',413)}
   chunks.push(value)
 }
 const form=await new Response(new Blob(chunks),{headers:{'Content-Type':req.headers.get('content-type')}}).formData(),body=String(form.get('body')||'').trim(),image=form.get('photo'),n=form.get('nonce')
 check(/^[a-f0-9-]{36}$/.test(n)&&(body||image)&&body.length<=(image?850:3000),'消息为空或太长')
 if(image){
   check(image instanceof File&&image.size<=maxFile&&image.type==='image/jpeg','请上传小于 3.5 MB 的图片')
   const b=new Uint8Array(await image.slice(0,3).arrayBuffer())
   check(b[0]===255&&b[1]===216&&b[2]===255,'图片格式不正确')
 }
 await incoming(v,form.get('source'),n,body,image,ip)
 return json({ok:true})
}
// 首次开通。所有敏感值来自部署者自己设置的 Cloudflare Secrets。
// 只访问 Telegram 官方接口，不向模板作者发送数据。
const protection={'cache-control':'no-store','referrer-policy':'same-origin','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"}
const page=(body,status=200,type='text/html')=>new Response(body,{status,headers:{...protection,'content-type':type+'; charset=utf-8'}})
function splash(title,detail,button=false,success=false){
 return page(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>在线客服 · 初始化</title>
 <style>*{box-sizing:border-box}body{background:#eaf3f1;color:#143838;font:16px/1.8 system-ui,sans-serif;padding:7vh 15px}main{max-width:525px;margin:auto;background:white;padding:34px;border-radius:22px;box-shadow:0 10px 40px #103d4412}small{color:#087366}h1{font-size:25px;margin:8px 0}button,a{display:block;font:inherit;text-decoration:none;cursor:pointer;background:#006d61;color:white;border:none;text-align:center;border-radius:12px;padding:11px;width:100%}p{white-space:pre-line}</style>
 <main><small>独立部署 · 在线客服</small><h1>${title}</h1><p>${detail}</p>${button?'<form method="POST" action="/setup"><button>初始化数据库并连接机器人</button></form>':success?'<a href="/">打开客服网页</a>':'<a href="/">重新检查</a>'}</main></html>`)
}
const configuration=async(db)=>{
 try{return JSON.parse((await db.prepare("SELECT v FROM settings WHERE k='desk_config'").first())?.v||'null')}
 catch(err){if(String(err.message).includes('no such table'))return null;throw err}
}
async function setup(req,env,url,group,botId){
 if(req.method!=='POST'||req.headers.get('Origin')!==url.origin||url.protocol!=='https:')return json({error:'请从本站正式首页操作'},403)
 if(!/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)&&env.PUBLIC_ORIGIN!==url.origin)
   return splash('请使用正式网址','请打开正式 workers.dev 域名进行初始化。自定义域名需先在 Cloudflare 设置 PUBLIC_ORIGIN 为完整 HTTPS 根地址。')
 const db=env.DB
 const api=async(method,data={})=>{
   const r=await fetch('https://api.telegram.org/bot'+env.TOKEN+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),redirect:'manual',signal:AbortSignal.timeout(12000)})
   const o=await r.json()
   if(!o.ok)throw Error(method)
   return o.result
 }
 await db.batch(SCHEMA.split(';').map(t=>t.trim()).filter(Boolean).map(t=>db.prepare(t)))
 const nonce=crypto.randomUUID(),time=Date.now()
 const lock=await db.prepare("INSERT INTO limits(k,n,expires) VALUES('setup',1,?) ON CONFLICT(k) DO UPDATE SET expires=excluded.expires WHERE limits.expires<? RETURNING k").bind(time+120000,time).first()
 if(!lock)return splash('正在开通','请等待两分钟，再刷新首页。')
 try{
   const saved=await configuration(db)
   if(saved?.ready)return splash('已完成初始化','请打开客服网页。',false,true)
   const target=url.origin+'/hook'
   if(saved&&(saved.group!==group||saved.botId!==botId||saved.origin!==url.origin))return splash('配置不匹配','请恢复原来的机器人、群和域名。不同项目请使用新的数据库。')
   const me=await api('getMe')
   if(String(me.id)!==botId)return splash('请检查 Token','请使用 BotFather 提供的完整 Token。')
   const old=await api('getWebhookInfo')
   if(old.url&&(!saved||old.url!==target))return splash('原机器人已有绑定','未改动原有服务。请使用新建的专用机器人，或核实是否选错了数据库。')
   const chat=await api('getChat',{chat_id:group})
   if(String(chat.id)!==group||chat.type!=='supergroup'||!chat.is_forum||chat.username)return splash('请检查客服群','使用私密超级群，开启话题并保存。重新复制群内消息链接。')
   const self=await api('getChatMember',{chat_id:group,user_id:me.id})
   if(self.status!=='administrator'||!self.can_manage_topics)return splash('缺少权限','把机器人设为群管理员，授予管理话题权限，再回首页重试。')
   const owner=(await api('getChatAdministrators',{chat_id:group})).find(a=>a.status==='creator'&&!a.user.is_bot)
   if(!owner||owner.is_anonymous)return splash('请检查群主身份','请群主关闭管理员设置中的保持匿名，再试一次。')
   const cfg=saved||{botId,group,origin:url.origin,owner:String(owner.user.id),name:me.first_name||'在线客服',secret:await hash(nonce+crypto.randomUUID()),ready:false}
   const store=()=>db.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES('desk_config',?)").bind(JSON.stringify(cfg)).run()
   await store()
   await api('setWebhook',{url:target,secret_token:cfg.secret,allowed_updates:['message','callback_query'],max_connections:1})
   if((await api('getWebhookInfo')).url!==target)throw Error('setWebhook')
   cfg.ready=true
   await store()
   return splash('客服已开通','把首页地址发给访客。请群主在群里以个人账号发 /online 上线。\n从网页和机器人私聊各发一条测试消息，在群话题内引用原消息回复。',false,true)
 }catch(e){
   const hints={getMe:'请检查 Token。',getChat:'请确认机器人已经加入对应群，群消息链接正确。',getChatMember:'检查机器人管理员权限。',getChatAdministrators:'请检查机器人和群主的管理员权限。',setWebhook:'请核对正式域名及 Telegram 连接，再从首页重试。'}
   return splash('还未完成',hints[e.message]||'请检查网络与数据库绑定，再从首页重试。')
 }finally{await db.prepare("DELETE FROM limits WHERE k='setup' AND expires=?").bind(time+120000).run()}
}
export default {async fetch(req,env){
 try{
   const url=new URL(req.url),p=url.pathname
   if(p==='/app.js')return page(APP,200,'text/javascript')
   if(!['/','/setup','/hook','/api/chat','/api/send','/api/read','/api/photo'].includes(p))return page('Not found',404)
   const token=(env.TOKEN||'').trim(),link=(env.GROUP_LINK||'').trim()
   const bot=token.match(/^(\d+):[\w-]{20,100}$/)
   const m=link.match(/^https:\/\/t\.me\/c\/([1-9]\d{0,11})\/\d+(?:\/\d+)?\/?(?:\?[^\s]*)?$/)
   if(!env.DB||!bot||!m){
     if(p!=='/')return json({error:'尚未配置'},503)
     return splash('请完成 Cloudflare 配置',[!env.DB?'绑定 D1 数据库，变量名 DB。':'',!bot?'设置密钥 TOKEN，填入专用机器人的完整 Token。':'',!m?'设置密钥 GROUP_LINK，填入 https://t.me/c/ 开头的群消息链接。':''].filter(Boolean).join('\n'))
   }
   const group=String(-1000000000000n-BigInt(m[1]))
   const cfg=await configuration(env.DB)
   if(!cfg?.ready){
     if(p==='/setup')return await setup(req,{DB:env.DB,TOKEN:token,PUBLIC_ORIGIN:env.PUBLIC_ORIGIN},url,group,bot[1])
     if(p!=='/')return json({error:'请先完成初始化'},503)
     return splash('最后一步','请确认这是你自己的正式 Worker 地址。只绑定你在 Cloudflare 配置的专用机器人和客服群。已存在其他 Webhook 时会停止。',true)
   }
   if(cfg.origin!==url.origin||cfg.group!==group||cfg.botId!==bot[1])return page('请确认当前域名、数据库、机器人及群绑定与原配置一致。',403)
   if(p==='/')return page(HTML)
   if(p==='/setup')return page('已经开通，无需重复设置。',409)
   const brand=(env.BRAND||cfg.name).slice(0,40)
   return await handle(req,{DB:env.DB,TOKEN:token,SECRET:cfg.secret,GROUP:group,STAFF:cfg.owner,BRAND:brand,WELCOME:'你好，欢迎咨询'+brand+'。请描述问题，截图请先打码。'})
 }catch(e){return json({error:e.status?e.message:'服务暂不可用，请检查 D1 绑定和网络。'},e.status||502)}
}}

const SCHEMA="CREATE TABLE IF NOT EXISTS chats(\n id INTEGER PRIMARY KEY AUTOINCREMENT, visitor TEXT UNIQUE NOT NULL, source TEXT NOT NULL,\n thread INTEGER UNIQUE, owner TEXT, state TEXT DEFAULT 'wait', lease INTEGER DEFAULT 0);\nCREATE TABLE IF NOT EXISTS messages(\n id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL, nonce TEXT NOT NULL,\n role TEXT NOT NULL, body TEXT NOT NULL, photo TEXT, ts INTEGER NOT NULL, UNIQUE(chat,nonce));\nCREATE INDEX IF NOT EXISTS chat_seq ON messages(chat,id);\nCREATE TABLE IF NOT EXISTS limits(k TEXT PRIMARY KEY, n INTEGER, expires INTEGER);\nCREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);\n\nCREATE TABLE IF NOT EXISTS followups(\n chat INTEGER PRIMARY KEY, note TEXT NOT NULL DEFAULT '', queued INTEGER NOT NULL);\nCREATE INDEX IF NOT EXISTS follow_order ON followups(queued,chat);\n"

const HTML="<!doctype html>\n<html lang=\"zh-CN\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><title>在线客服</title>\n<style>\n*{box-sizing:border-box}body{margin:0;background:#e8efef;color:#173a40;font:15px/1.65 \"Microsoft Yahei\",system-ui,sans-serif;display:grid;place-items:center;height:100dvh}main{width:min(100%,680px);height:min(92dvh,880px);background:#f6f9f9;border:1px solid #d6e1e0;box-shadow:0 18px 64px #113d4215;border-radius:25px;overflow:hidden;display:flex;flex-direction:column}header{background:#103d44;color:white;display:flex;align-items:center;padding:21px 24px;gap:13px}svg{width:26px;height:26px}b.logo{color:#103d44;background:#adf5d9;width:46px;height:46px;border-radius:16px;display:grid;place-items:center}strong{font-size:18px;letter-spacing:1px}small{font-size:12px;display:block;color:#c7dfde}#status:before{content:'●';margin-right:6px;color:#ffce7d}#status.on:before{color:#74efbf}button,textarea{font:inherit}button{cursor:pointer;border:0;background:none;color:inherit}header button{font-size:13px;margin-left:auto;border:1px solid #ffffff45;border-radius:16px;padding:4px 12px}section{overflow:auto;padding:20px 24px;flex:1;min-height:0}article{width:fit-content;max-width:86%;margin-bottom:18px;overflow-wrap:anywhere}article small{color:#698185;margin:0 3px 4px}article div{padding:12px 16px;white-space:pre-wrap;background:#fff;border:1px solid #e1e9e9;border-radius:4px 16px 16px}.me{margin-left:auto}.me div{background:#006d65;color:white;border:0;border-radius:16px 4px 16px 16px}.me small{text-align:right}img{display:block;max-width:100%;max-height:270px;border-radius:8px;cursor:zoom-in}nav{display:flex;flex-wrap:wrap;gap:8px}nav button,#file{border:1px solid #c1dcda;color:#006d65;padding:6px 12px;border-radius:18px;background:white;font-size:13px}footer{background:white;padding:12px 18px 15px;border-top:1px solid #e4ebea}aside{font-size:12px;color:#617779;text-align:center;padding:6px 12px}form{display:flex;align-items:center;gap:8px}textarea{flex:1;resize:none;border:none;outline:none;padding:10px;background:#f4f7f7;border-radius:12px;height:66px;min-width:0}textarea:focus{box-shadow:0 0 0 2px #83cebd}#send{background:#006d65;color:white;padding:10px 18px;border-radius:12px}button:disabled{opacity:.45}dialog{border:0;border-radius:18px;padding:24px;color:inherit;max-width:min(92vw,450px)}dialog::backdrop{background:#102c3688}dialog button{background:#006d65;color:white;padding:6px 24px;border-radius:10px}#err{color:#ae3c20;font-size:13px}#file{margin-bottom:8px}#hint{color:#617779;text-align:center;font-size:12px;margin-bottom:16px}#pick{display:grid;place-items:center;color:#36666a}#zoom{max-width:95vw;padding:8px}#zoom img{max-height:85dvh;cursor:zoom-out}\n@media(max-width:700px){main{height:100dvh;border:0;border-radius:0}section{padding:16px}footer{padding:10px 10px max(12px,env(safe-area-inset-bottom))}header{padding:15px 16px}textarea{font-size:16px}#send{padding:10px 13px}}\n</style>\n<main><header><b class=\"logo\"><svg viewBox=\"0 0 24 24\" fill=\"currentColor\"><path d=\"M1 11 23 2l-6 20-6-7 7-8-10 6Z\"/></svg></b><div><strong>在线客服</strong><small id=\"status\">连接中…</small></div><button id=\"info\">咨询须知</button></header>\n<section id=\"log\" aria-live=\"polite\"><div id=\"hint\">无需注册 · 在此页面查看回复</div><nav id=\"quick\"><button>产品咨询</button><button>使用帮助</button><button>售后服务</button><button>其他问题</button></nav></section>\n<aside>请勿发送验证码、密码或助记词，截图请先打码。</aside>\n<footer><div id=\"err\" role=\"alert\"></div><button hidden id=\"file\"></button><form><input type=\"file\" hidden id=\"upload\" accept=\"image/jpeg,image/png,image/webp\"><button type=\"button\" id=\"pick\" aria-label=\"添加截图\"><svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\"><rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"4\"/><circle cx=\"9\" cy=\"9\" r=\"1.6\"/><path d=\"m4 18 5-5 3 3 4-5 5 6\"/></svg></button><textarea aria-label=\"消息内容\" maxlength=\"3000\" placeholder=\"输入你的问题…\"></textarea><button id=\"send\" disabled>发送</button></form></footer></main>\n<dialog id=\"intro\"><strong>咨询须知</strong><p>消息、图片及链接中的来源标记会交给客服团队处理，消息通过 Telegram 内部工作群接收。请先遮挡个人敏感信息。</p><p>暂不支持跨设备找回记录。请使用同一浏览器返回查看回复，清除 Cookie 将失去会话入口。请勿在共用设备上咨询敏感问题。</p><button>知道了</button></dialog><dialog id=\"zoom\"><img alt=\"查看截图\"></dialog>\n<script type=\"module\" src=\"/app.js\"></script></html>\n"

const APP="const $=s=>document.querySelector(s),log=$('#log'),box=$('textarea'),err=$('#err'),send=$('#send'),quick=$('#quick')\nconst source=new URLSearchParams(location.search).get('from')||'direct'\nlet last=0,ready=false,pending=false,loading=false,image=null,nonce=crypto.randomUUID(),timer,closed=false\nconst watching=new Map(),queue=new Map()\nlet busy=false,scheduled=false\nfunction scheduleRead(ms){\n if(busy||scheduled||!queue.size)return\n scheduled=true\n setTimeout(flushRead,ms)\n}\nasync function flushRead(){\n scheduled=false;busy=true\n const ids=Array.from(queue.keys()).slice(0,8)\n let retry=ids\n try{\n   const result=await request('read',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids}),keepalive:true})\n   if(Array.isArray(result.retry))retry=result.retry\n }catch{}\n for(const id of ids){\n   const n=queue.get(id)\n   queue.delete(id)\n   if(retry.includes(id)&&n<6)queue.set(id,n+1)\n }\n busy=false\n scheduleRead(retry.length?Math.min(30000,1000*2**(queue.get(retry[0])||0)):500)\n}\nfunction visible(el){\n if(document.hidden||!document.hasFocus()||document.querySelector('dialog[open]'))return false\n const img=el.querySelector('img')\n if(img&&!img.naturalWidth)return false\n const b=el.lastElementChild.getBoundingClientRect(),r=log.getBoundingClientRect(),v=window.visualViewport\n const h=Math.min(b.bottom,r.bottom,v?v.offsetTop+v.height:innerHeight)-Math.max(b.top,r.top,v?v.offsetTop:0)\n return b.height>0&&h>=Math.min(b.height*.6,96)&&b.right>0&&b.left<innerWidth\n}\nfunction scanRead(){\n for(const [el,w] of watching){\n   if(!visible(el)){clearTimeout(w.timer);w.timer=null;continue}\n   if(!w.timer)w.timer=setTimeout(()=>{\n     w.timer=null\n     if(!visible(el))return\n     watching.delete(el);queue.set(w.id,0);scheduleRead(120)\n   },800)\n }\n}\nfor(const event of ['focus','blur','resize','scroll','visibilitychange','load','close','click'])\n window.addEventListener(event,scanRead,true)\nwindow.visualViewport?.addEventListener('resize',scanRead)\nfunction bubble(role,body,ts,id,receipt){\n const item=document.createElement('article'),name=document.createElement('small'),text=document.createElement('div')\n if(role==='访客')item.className='me'\n name.textContent=(role==='访客'?'我':role)+(ts?'　'+new Date(ts).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}):'')\n text.textContent=body\n if(id){\n   const pic=new Image();pic.alt='查看图片';pic.src='/api/photo?id='+id\n   pic.onclick=()=>{$('#zoom img').src=pic.src;$('#zoom').showModal()}\n   pic.onload=()=>{if(!pending&&id===last)log.scrollTop=log.scrollHeight}\n   text.prepend(pic)\n }\n item.append(name,text);log.insertBefore(item,quick);if(receipt)watching.set(item,{id:receipt})\n}\nasync function request(path,opts={}){\n const r=await fetch('/api/'+path,{...opts,signal:AbortSignal.timeout(35000)})\n const data=await r.json()\n if(!r.ok)throw Error(data.error||'服务异常')\n return data\n}\nfunction buttons(){send.disabled=!ready||pending||closed;box.disabled=pending;$('#pick').disabled=pending;send.textContent=pending?'发送中':'发送'}\nconst echoes=new Map()\nlet activeAt=Date.now(),again=false\nfunction interval(ms){return ms<30000?1000:ms<90000?2000:ms<300000?4000:10000}\nasync function poll(){\n if(loading){again=true;return}\n const started=Date.now()\n loading=true;clearTimeout(timer)\n let delay=last?5000:30000\n try{\n   let d=await request('chat?after='+last)\n   if(d.init){\n     if(ready)return location.reload()\n     d=await request('chat?after=0')\n     if(d.init)throw Error('请允许浏览器使用 Cookie')\n   }\n   if(!ready){\n     const brand=d.brand||'在线客服'\n     document.title=brand\n     $('header strong').textContent=brand\n     bubble(brand,d.welcome);ready=true\n   }\n   const bottom=log.scrollHeight-log.scrollTop-log.clientHeight<100||!last\n   if(d.messages.length)activeAt=Date.now()\n   for(const m of d.messages){\n     if(m.id<=last)continue\n     const el=echoes.get(m.clientId)\n     if(el){el.remove();echoes.delete(m.clientId)}\n     bubble(m.role,m.body,m.ts,m.image?m.id:null,m.awaiting?m.id:null);last=m.id}\n   if(last)quick.style.display='none'\n   if(bottom)log.scrollTop=log.scrollHeight\n   scanRead()\n   closed=d.state==='blocked'\n   $('#hint').textContent=(d.id?'会话 #'+d.id+' · ':'')+'同一浏览器可返回查看回复'\n   $('#status').textContent=closed?'会话不可用':d.state==='active'?'客服团队接待中':d.online?'在线 · '+(d.id?'等待接待':'欢迎咨询'):'留言模式 · 稍后回复'\n   $('#status').className=d.online?'on':''\n   if(last)delay=d.messages.length===60?50:Math.max(450,interval(Date.now()-activeAt)-(Date.now()-started))\n }catch(e){$('#status').textContent='连接中断，正在重试';if(!ready)err.textContent=e.message;delay=5000}\n finally{loading=false;buttons();if(!document.hidden)timer=setTimeout(poll,again?50:delay);again=false}\n}\n$('#info').onclick=()=>$('#intro').showModal()\n$('#intro button').onclick=()=>$('#intro').close()\n$('#zoom').onclick=()=>$('#zoom').close()\nquick.onclick=e=>{if(e.target.tagName==='BUTTON'&&!pending){box.value='我想咨询'+e.target.textContent+'，';box.focus();nonce=crypto.randomUUID()}}\n$('#pick').onclick=()=>$('#upload').click()\n$('#file').onclick=()=>{if(!pending){image=null;$('#file').hidden=true;nonce=crypto.randomUUID()}}\n$('#upload').onchange=async e=>{\n const f=e.target.files[0];e.target.value='';if(!f)return\n pending=true;buttons()\n try{\n   if(!['image/jpeg','image/png','image/webp'].includes(f.type)||f.size>10000000)throw Error()\n   const img=await createImageBitmap(f),canvas=document.createElement('canvas'),scale=Math.min(1,1920/Math.max(img.width,img.height))\n   canvas.width=img.width*scale;canvas.height=img.height*scale\n   const g=canvas.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,canvas.width,canvas.height);g.drawImage(img,0,0,canvas.width,canvas.height);img.close()\n   const result=await new Promise(done=>canvas.toBlob(done,'image/jpeg',.84))\n   if(!result||result.size>3500000)throw Error()\n   image=result;nonce=crypto.randomUUID();$('#file').textContent='已选截图 · 点击移除 ×';$('#file').hidden=false;err.textContent=''\n }catch{err.textContent='请选择 10 MB 内的 JPG、PNG 或 WebP 图片'}\n finally{pending=false;buttons()}\n}\nbox.oninput=()=>nonce=crypto.randomUUID()\nbox.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&matchMedia('(pointer:fine)').matches){e.preventDefault();$('form').requestSubmit()}}\n$('form').onsubmit=async e=>{\n e.preventDefault()\n if(send.disabled||(!box.value.trim()&&!image))return\n if(image&&box.value.length>850){err.textContent='图片说明最多 850 字';return}\n pending=true;buttons();err.textContent=''\n const fd=new FormData();fd.set('body',box.value);fd.set('source',source);fd.set('nonce',nonce)\n if(image)fd.set('photo',image,'image.jpg')\n const key=nonce\n activeAt=Date.now()\n bubble('访客',(image?'[图片] ':'')+box.value.trim(),Date.now())\n const echo=quick.previousElementSibling\n echoes.set(key,echo)\n echo.firstElementChild.textContent='我　发送中…'\n log.scrollTop=log.scrollHeight\n try{\n   await request('send',{method:'POST',body:fd,headers:{'X-Desk':'1'}})\n   box.value='';image=null;$('#file').hidden=true;nonce=crypto.randomUUID()\n   echo.firstElementChild.textContent='我　已发送'\n   activeAt=Date.now();void poll()\n }catch(ex){\n   if(echoes.has(key)){\n     echoes.delete(key);echo.remove()\n     err.textContent=ex.message+' · 未确认发送，内容已保留，请核对后重试'\n   }else{box.value='';image=null;$('#file').hidden=true;nonce=crypto.randomUUID()}\n   void poll()\n }\n finally{pending=false;buttons();box.focus()}\n}\ndocument.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden)poll()})\npoll()\n"
