const $ = id => document.getElementById(id);
const icons = {
  plus:"M5 12h14M12 5v14", search:"M20 20l-5-5 M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0",
  arrow:"M4 12h16m-7-7 7 7-7 7", down:"M6 9l6 6 6-6", out:"M5 19 18 6M6 6h12v12",
  x:"M5 5l14 14M19 5 5 19", refresh:"M20 10a8 8 0 0 0-14-3L4 10m0-6v6h6M4 14a8 8 0 0 0 14 3l2-3m0 6v-6h-6",
  sliders:"M3 7h9m4 0h5M3 17h4m4 0h10M16 7a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 1 1 4.4 0M11 17a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 1 1 4.4 0"
};
const svg = (name, attributes, text) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [k,v] of Object.entries(attributes)) el.setAttribute(k, v);
  if (text !== undefined) el.textContent = text;
  return el;
};
function icon(name) {
  const i = document.createElement("i"), g = svg("svg", {viewBox:"0 0 24 24","aria-hidden":true});
  g.append(svg("path", {d:icons[name]})); i.append(g); return i;
}
document.querySelectorAll("i[data-icon]").forEach(i => i.replaceWith(icon(i.dataset.icon)));
function el(tag, cls = "", text = "") {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function button(title, fn, cls = "outline") {
  const b = el("button", cls, title);
  b.type = "button"; b.onclick = () => run(b, fn);
  return b;
}
const colors = ["#284e51","#b85337","#71928e","#d6aa75","#596876","#c6c9bc"];
const labels = { notebook:"随手记", "user-note":"手记" };
const sourceName = id => info?.groups.find(g => g.id === id)?.label || (Object.hasOwn(labels,id) ? labels[id] : id);
const number = n => n.toLocaleString("en-US");
const date = raw => {
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d) ? null : d;
};
const pad = n => String(n).padStart(2,"0");
const today = new Date();
$("today").textContent = [today.getFullYear(),pad(today.getMonth()+1),pad(today.getDate())].join(" . ") + "   /   " +
  today.toLocaleDateString("zh-CN",{weekday:"long"});
const examples = [
  ["创作手记","海边的光，落在水面和墙之间。下午四点，逆光把人的影子拉长。下一次从长廊的尽头往回拍。"],
  ["工作笔记","为阅读页保留一行出处。标题下只放日期，原文和笔记分开，两者都能从索引找到。"],
  ["日常片段","沿河慢走的路线。过了第二座桥，沿老码头走到渡口，傍晚可以看到归航的船。"],
  ["创作手记","镜头里的距离。第一张交代环境，第二张靠近人物，最后留给远处刚刚亮起的灯。"],
  ["阅读摘记","关于空间与时间的笔记。尝试用一张清晨的空椅和另一张散场的长廊，讲同一个故事。"],
  ["工作笔记","整理书架的索引。保留最初的笔记和页码，把新想法写在旁边。"],
  ["创作手记","雨停之后。等水面平静下来，让天光、建筑和人同时倒映在岸边。"],
  ["日常片段","周末去听潮。把第一班轮渡的时间写在了笔记本的扉页。"]
].map(([source,summary],i) => ({ id:"sample-"+i, rev:1, source, summary, time:Date.now()-(i+1)*86400000 }));
const demo = { mode:"sample", total:examples.length, pending:0,
  groups:[...new Set(examples.map(r=>r.source))].map(id=>({id,count:examples.filter(r=>r.source===id).length})).sort((a,b)=>b.count-a.count) };
let info = demo, auth = "", page = "index", query = "", source = "", next = null, request = 0, timer;
const panel = $("panel");
const unsent = new Map(), running = new WeakSet();
let back, view = 0;
const errors = {
  invalid_text:"请检查字数和不可见字符。", invalid_request:"输入格式有误，请检查内容。", version_changed:"这条记忆已更新，请重新打开。",
  unauthorized:"令牌无效或本次连接已过期。", stale_proposal:"申请已过期或已处理，请刷新列表。", unchanged:"内容还没有变化。",
  owner_required:"未获得本人批准，记忆没有改动。", busy:"有一笔修改正在确认，请稍后再试。", publish_failed:"发布未完成，请查阅本机回执。",
  not_editable:"这是一条派生记录，请更正原始记忆。", queue_full:"待确认列表已满，请先处理现有申请。",
  not_found:"这条记录已不可用。", unknown_ticket:"未找到申请，请重新核对。"
};
function toast(text) {
  const t = $("toast"); clearTimeout(timer);
  (panel.open ? panel : document.body).append(t);
  t.textContent = text; t.hidden = false;
  timer = setTimeout(()=>t.hidden=true,3900);
}
async function run(target, fn) {
  if (target?.disabled || running.has(target)) return;
  // Native disabled buttons lose focus before a dialog can remember its opener.
  if (target) { running.add(target); target.setAttribute("aria-busy","true"); }
  try { await fn(); }
  catch (e) { toast(errors[e.message] || "请求未完成，请检查连接后重试。"); }
  finally { if (target) { running.delete(target); target.removeAttribute("aria-busy"); } }
}
async function api(name, data = {}, key = auth) {
  const r = await fetch("/local/"+name, { method:"POST", cache:"no-store", redirect:"error",
    headers:{"Content-Type":"application/json", ...(key && {Authorization:"Bearer "+key})},
    body:JSON.stringify(data) });
  if (!r.ok) {
    if (r.status === 401) {
      if (auth && auth === key) await disconnect();
      throw Error("unauthorized");
    }
    throw Error((await r.json().catch(()=>({}))).error || "error");
  }
  return r.json();
}
function modal(title, caption, parts, actions = []) {
  back = undefined;
  view++;
  $("label").textContent = caption; $("panel-title").textContent = title;
  $("content").replaceChildren(...parts); $("bar").replaceChildren(...actions);
  $("toast").hidden = true;
  if (!panel.open) panel.showModal();
  document.querySelector(".inside").scrollTop = 0;
}
const quiet = text => el("p","quiet",text);
function marked(tag, cls, value, term) {
  const element = el(tag, cls);
  const at = term ? value.indexOf(term) : -1;
  if (at < 0) element.textContent = value;
  else element.append(value.slice(0,at),el("mark","",term),value.slice(at+term.length));
  return element;
}
function difference(before, after) {
  const a = [...before], b = [...after];
  let left = 0, right = 0;
  const size = Math.min(a.length,b.length);
  while (left < size && a[left]===b[left]) left++;
  while (right < size-left && a[a.length-1-right]===b[b.length-1-right]) right++;
  return [a,b].map((chars,i)=>{
    const p = el("p",i ? "extract" : "reading");
    const end = chars.length-right;
    p.append(chars.slice(0,left).join(""));
    if (end > left) p.append(el(i ? "ins" : "del","",chars.slice(left,end).join("")));
    p.append(chars.slice(end).join(""));
    return p;
  });
}
function section(title,text) {
  const div = el("div","rule");
  div.append(el("h3","",title),quiet(text));
  return div;
}
function showConnection() {
  const parts = [], actions = [];
  if (auth) {
    const endpoint = info.endpoint;
    const prompt = "用安全凭据里的记忆海 Bearer 令牌连接 " + endpoint +
      "（Streamable HTTP）。默认只读，先用 memory_context，需要时用 memory_get。修改只提交 memory_propose，回执为 applied 才算生效。";
    parts.push(quiet(number(info.total)+" 条记忆  /  "+info.groups.length+" 个来源"),
      section("接入 Harness","将令牌填进客户端的凭据设置。下面的指令不包含密钥。"),
      el("pre","",prompt),button("复制接入指令",()=>copy(prompt)),
      section("授权范围","普通记忆可检索和回查。新增或更正必须在这台电脑核对、逐笔批准。令牌不能代为同意。"),
      section("压缩与蒸馏",info.model.model ?
        info.model.model+"  ·  输入 "+number(info.model.input)+" / 输出 "+number(info.model.output)+" tokens。仅索引原句，不替换原文。临床与凭证标记的内容仅在本地处理。" :
        "使用本地原句摘录。原文始终保留，可通过记录编号回查。"));
    actions.push(button("断开本页",async()=>{
      try { await api("logout"); } finally { await disconnect(); }
    }));
  } else {
    const key = el("input","input"); key.type = "password"; key.placeholder = "输入访问令牌"; key.autocomplete = "off";
    const file = el("input","input"); file.type = "file"; file.accept=".token,.txt"; file.setAttribute("aria-label","选择令牌文件");
    file.onchange = () => run(file,async()=>{ if (file.files[0]?.size <= 512) { key.value=(await file.files[0].text()).trim(); await login(key.value); } });
    const submit = button("连接",()=>login(key.value.trim()),"primary");
    key.onkeydown=e=>{ if(e.key==="Enter")submit.click(); };
    parts.push(quiet("当前展示的是示例记录。输入令牌，或直接选择本机的令牌文件。令牌只在这个标签页的内存中使用。"), key, file,
      section("第一次使用","选择服务配置的令牌文件，或使用本机的工作台快捷方式。连接后可复制不含密钥的 Harness 接入指令。"));
    actions.push(submit);
  }
  modal(auth?"连接与权限":"连接记忆海","CONNECTION",parts,actions);
}
async function disconnect() {
  unsent.clear();
  view++;
  auth=""; info=demo; source=query=$("query").value=""; page="index"; panel.close();
  for (const id of ["queue","sources","map","rows","distribution","mapTitle"]) $(id).replaceChildren();
  await render();
}
async function login(key) {
  if (!key) throw Error("unauthorized");
  info = await api("overview", {}, key); auth = key;
  source=query=$("query").value=""; panel.close();
  await render();
}
async function copy(value) { await navigator.clipboard.writeText(value); toast("已复制"); }
function compose(record) {
  if (!auth) return showConnection();
  const previous = document.querySelector(".inside").scrollTop;
  const draftKey = record ? JSON.stringify([record.id,record.rev]) : "new";
  const input = el("textarea"); input.maxLength=info.maxLength; input.value=unsent.get(draftKey) ?? record?.summary ?? "";
  input.setAttribute("aria-label","记忆内容"); input.placeholder="写下要保留的事实、约定或想法…";
  const remaining = el("p","meta");
  input.oninput=()=>{
    const changed = input.value !== (record?.summary || "");
    if (changed) unsent.set(draftKey,input.value); else unsent.delete(draftKey);
    remaining.textContent=(changed?"草稿仅存本页  ·  ":"")+number(input.value.length)+" / "+number(info.maxLength);
  };
  input.oninput();
  const cancel=()=>{
    if (!record) return panel.close();
    showDetail(record);
    document.querySelector(".inside").scrollTop=previous;
    $("bar").querySelector(".primary")?.focus({preventScroll:true});
  };
  modal(record?"更正记忆":"写一条记忆",record?"REVISION":"NEW MEMORY",
    [quiet("这里只写普通记忆。请勿填写临床史、密钥或口令。提交后还要由你单独批准。"),input,remaining],
    [button(record?"返回原文":"收起",cancel),button("核对修改",async()=>{
      const summary = input.value, key = auth;
      const proposed = await api("memory_propose",{ summary, id:record?.id, rev:record?.rev });
      if (auth!==key) return;
      if (unsent.get(draftKey)===summary) unsent.delete(draftKey);
      const drafts = await api("pending",{},key);
      if (auth!==key) return;
      const draft = drafts.find(d=>d.ticket===proposed.ticket);
      if (!draft) throw Error("stale_proposal");
      info.pending=drafts.length; header();
      if (panel.open && input.isConnected && summary===input.value) review(draft);
      else toast("申请已放入「待我确认」。");
    },"primary")]);
  back = cancel;
  input.focus();
}
async function detail(item) {
  const opened = ++view, state = request, key = auth;
  const r = auth ? await api("memory_get",{id:item.id,rev:item.rev}) : item;
  if (opened !== view || state !== request || auth !== key) return;
  showDetail(r);
}
function showDetail(r) {
  const result = el("div"), parts = [quiet("#"+r.id+"  ·  "+ (date(r.time)?.toLocaleString("zh-CN") || "日期未标注")),
    marked("p","reading",r.summary,query),result];
  const actions=[button("复制原文",()=>copy(r.summary))];
  if(r.noExport) parts.push(quiet("仅本地处理，此记录不会发往蒸馏模型。"));
  if (auth && info.model?.model && !r.noExport) actions.push(button("提取原句",async()=>{
    result.replaceChildren(quiet("正在选择原句…"));
    const key = auth, out = await api("distill",{id:r.id,rev:r.rev});
    if (auth!==key || !result.isConnected) return;
    info.model=out.info;
    result.replaceChildren(out.extracts.length ? el("p","extract",out.extracts.join("\n\n")) :
      quiet(({ local_only:"这条记录仅在本地保留。",busy:"蒸馏机正忙，请稍后再试。" })[out.state] || "暂时没有可用摘录，原文已保留。"));
  }));
  if (r.editable!==false) actions.push(button("更正",()=>compose(r),"primary"));
  modal(sourceName(r.source),"MEMORY  /  "+(auth?"原文":"示例"),parts,actions);
}
function review(draft) {
  const revise = draft.id!==undefined;
  const parts=[quiet(draft.origin+"  ·  "+(revise?sourceName(draft.source)+"  /  #"+draft.id:"新增")),
    quiet("有效期至 "+new Date(draft.expires).toLocaleTimeString("zh-CN"))];
  const [before,after] = difference(draft.before || "",draft.after);
  if (revise) parts.push(section("原文",""),before);
  parts.push(section("拟写入",""),revise ? after : el("p","extract",draft.after),
    quiet("核对码  "+draft.digest.slice(0,12)+"  ·  仅限本次。请在独立窗口再次核对原文与拟写入内容。"));
  const act = async action=>{
    const key = auth, present = view;
    const decisions = [...$("bar").querySelectorAll("button")];
    decisions.forEach(b=>b.disabled=true);
    const progress = quiet("请在独立窗口核对。批准后系统会校验新版本，原文仍可查阅。");
    if (action==="approve") {
      $("bar").prepend(progress);
      progress.setAttribute("role","status");
    }
    try {
      const outcome = await api("decide",{ ticket:draft.ticket, digest:draft.digest, action });
      if (key!==auth) return;
      if (view===present) panel.close();
      toast(({applied:"已写入记忆海",rejected:"已拒绝",conflict:"原文已变更，本次没有写入。",expired:"已过期"})[outcome.state] || "请检查回执");
      await refresh();
    } finally { progress.remove(); decisions.forEach(b=>b.disabled=false); }
  };
  modal(revise?"确认更正":"确认新增","REVIEW",
    parts,[button("拒绝",()=>act("reject")),button("用 "+info.approval+" 批准",()=>act("approve"),"accent")]);
}
function entry(record) {
  const b=button("",()=>detail(record),"entry"), t=el("time"), lines=el("span","lines");
  const d=date(record.time);
  t.append(el("b","",d?pad(d.getDate()):"—"),el("small","",d?d.getFullYear()+"."+pad(d.getMonth()+1):""));
  const match = query && record.summary.indexOf(query);
  const s = (match>22 ? "…"+record.summary.slice(match-12) : record.summary).trim(), at=s.search(/[。！？\n]/);
  const title = at>0 && at<50?s.slice(0,at):[...s].slice(0,40).join("");
  const remainder=s.slice(title.length).replace(/^[。\n\s]+/,"");
  lines.append(marked("strong","",title,query));
  if (remainder) lines.append(marked("span","excerpt",remainder,query));
  lines.append(el("span","entry-meta",sourceName(record.source)));
  b.append(t,lines,icon("out"));
  const li=el("div"); li.setAttribute("role","listitem"); li.append(b); return li;
}
function pickSource(id) {
  source=source===id?"":id;
  page="index";
  return render().then(()=>$("index").scrollIntoView({block:"start"}));
}
function legend(group, i) {
  const b=button("",()=>pickSource(group.id),"legend");
  b.setAttribute("aria-pressed",String(group.id===source));
  const swatch = svg("svg",{class:"swatch",viewBox:"0 0 10 10",width:"10",height:"10","aria-hidden":true});
  swatch.append(svg("rect",{width:10,height:10,fill:colors[i%colors.length]}));
  b.append(swatch,sourceName(group.id),el("span","value",number(group.count)));
  return b;
}
function ring(full) {
  const w=full?620:340,h=full?470:215, x=w/2,y=h/2,r=full?140:76;
  const picture=svg("svg",{viewBox:"0 0 "+w+" "+h,role:"img","aria-label":"按记忆数量划分的来源分布"});
  const groups=info.groups.filter(g=>g.count>0);
  const marks=full?120:72;
  for(let i=0;i<marks;i++){
    const a=i*Math.PI*2/marks, inside=r+(full?21:14),outside=inside+(i%6?3:8);
    picture.append(svg("line",{x1:x+inside*Math.cos(a),y1:y+inside*Math.sin(a),x2:x+outside*Math.cos(a),y2:y+outside*Math.sin(a),stroke:"#919f98","stroke-width":i%6?.7:1}));
  }
  picture.append(svg("circle",{cx:x,cy:y,r,fill:"none",stroke:"#e2e1da","stroke-width":full?22:12}));
  let offset=0;
  groups.forEach((group,i)=>{
    const fraction=group.count/info.total;
    const d=Math.max(.02,fraction*100-Math.min(.53,fraction*18));
    const arc=svg("circle",{cx:x,cy:y,r,fill:"none",class:"sector",stroke:colors[i%colors.length],
      "stroke-width":full?22:12,pathLength:100,transform:"rotate(-90 "+x+" "+y+")",
      "stroke-dasharray":d+" "+(100-d),"stroke-dashoffset":-offset});
    arc.append(svg("title",{},sourceName(group.id)+" · "+number(group.count)));
    arc.onclick=()=>run(null,()=>pickSource(group.id));
    if (full && fraction>=.055 && i<8) {
      const angle=((offset/100)+fraction/2)*2*Math.PI-Math.PI/2;
      const tx=x+199*Math.cos(angle),ty=y+199*Math.sin(angle);
      picture.append(svg("text",{x:tx,y:ty,"text-anchor":tx>x?"start":"end"},
        (fraction*100).toFixed(1)+"%"));
    }
    picture.append(arc); offset+=fraction*100;
  });
  picture.append(svg("text",{x,y:y+1,class:"total","text-anchor":"middle"},number(info.total)),
    svg("text",{x,y:y+26,"text-anchor":"middle"},info.groups.length+" 个来源"));
  return picture;
}
function header() {
  $("status").textContent=auth?"已连接":"示例模式";
  $("connect").classList.toggle("live",!!auth);
  $("badge").hidden=!info.pending; $("badge").textContent=info.pending;
  $("edition").textContent=info.mode==="sample"?"示例馆藏  ·  尚未连接":info.generation?"已发布  /  第 "+info.generation+" 版":"本地馆藏";
  document.querySelectorAll("nav button").forEach(b=>{
    if (b.dataset.page===page) b.setAttribute("aria-current","page"); else b.removeAttribute("aria-current");
  });
}
async function list(append=false) {
  const serial=++request;
  $("more").hidden=true;
  if (!append) $("rows").replaceChildren(quiet("正在查阅…"));
  $("heading").textContent=query?"检索结果":source?"来源索引":"最近收录";
  $("reset").hidden=$("filters").hidden=!(query||source);
  $("filters").textContent=[source&&sourceName(source),query&&"“"+query+"”"].filter(Boolean).join("  /  ");
  let result;
  try {
    result=auth? await (query?api("memory_search",{query,source,limit:20}):api("browse",{source,before:append?next:0,limit:12}))
      : {results:examples.filter(r=>(!source||r.source===source)&&r.summary.includes(query))};
  } catch (e) {
    if (request!==serial) return;
    $("rows").replaceChildren(el("p","empty",errors[e.message]||"读取失败，请检查服务后重试。"));
    throw e;
  }
  if (serial!==request) return;
  if(!append)$("rows").replaceChildren();
  $("rows").append(...result.results.map(entry));
  next=result.next;
  $("more").hidden=!next;
  if (!result.results.length && !append) $("rows").append(el("p","empty",query?"没有匹配的记忆。试试更短的关键词，或清除筛选。":"还没有记忆。点击「写记忆」保存第一条。"));
}
async function render() {
  const serial=++request;
  header();
  for (const id of ["index","atlas","review"]) $(id).hidden=page!==id;
  $("cover").hidden=page!=="index";
  if(page==="index") {
    $("distribution").replaceChildren(ring(false),...info.groups.slice(0,6).map(legend));
    await list();
  } else if(page==="atlas"){
    $("mapTitle").textContent="全部来源  /  "+info.groups.length;
    $("map").replaceChildren(ring(true));
    $("sources").replaceChildren(...info.groups.map(legend));
  } else {
    $("scope").textContent="权限仅限本次修改。申请 10 分钟内有效，批准后立即失效。";
    $("queue").replaceChildren();
    const pending=auth?await api("pending"):[];
    if(request!==serial)return;
    info.pending=pending.length; header();
    if(!pending.length) $("queue").append(el("p","empty",auth?"没有等待确认的修改。":"连接本机后，可以在这里核对每一笔申请。"));
    for (const draft of pending) {
      const box=el("article"), head=el("div","diff-row");
      head.append(el("h3","",draft.id?"更正  /  "+sourceName(draft.source)+"  #"+draft.id:"新增记忆"),
        button("核对内容",()=>review(draft),"primary"));
      box.append(head,el("p","",draft.after),quiet(draft.origin+"  /  "+draft.digest.slice(0,12)+"  /  "+new Date(draft.expires).toLocaleTimeString("zh-CN")+" 过期"));
      $("queue").append(box);
    }
  }
}
async function refresh() {
  const key=auth;
  if(key) {
    const nextInfo=await api("overview");
    if(key!==auth) return;
    info=nextInfo;
  }
  await render();
}
document.querySelectorAll("[data-page]").forEach(b=>b.onclick=()=>run(b,async()=>{
  if(b.classList.contains("brand")) source=query=$("query").value="";
  page=b.dataset.page; await render(); window.scrollTo(0,0);
}));
$("find").onsubmit=e=>{
  e.preventDefault();
  const value=$("query").value.trim();
  if(value && value.length<(info.minQuery||1))return toast("请至少输入 "+info.minQuery+" 个字。");
  query=value;
  run(null,list);
};
$("query").addEventListener("search",()=>{ if(!$("query").value && query){ query=""; run(null,list); } });
$("reset").onclick=()=>{source=query=$("query").value="";run(null,render);};
$("more").onclick=e=>run(e.currentTarget,()=>list(true));
$("refresh").onclick=$("check").onclick=e=>run(e.currentTarget,refresh);
$("add").onclick=()=>compose();
$("connect").onclick=showConnection;
$("close").onclick=()=>panel.close();
panel.oncancel=e=>{ if (back) { e.preventDefault(); back(); } };
panel.onclose=()=>{
  if (panel.open) return;
  view++; back=undefined;
  document.body.append($("toast"));
  $("label").textContent=$("panel-title").textContent="";
  $("content").replaceChildren(); $("bar").replaceChildren();
};
panel.onclick=e=>{if(e.target===panel && e.clientX<panel.getBoundingClientRect().left)panel.close();};
document.addEventListener("keydown",e=>{
  if (!panel.open && (e.key==="/" && e.target.tagName!=="INPUT" || (e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="k")) {
    e.preventDefault(); page="index"; run(null,async()=>{await render(); $("query").focus(); $("query").select();});
  }
});
let ticket=location.hash.slice(1);
if (ticket) history.replaceState(null,"",location.pathname);
await render();
if (ticket) await run(null,async()=>login((await api("redeem",{ticket})).session));
ticket="";
async function pulse() {
  if (!auth || document.hidden || panel.open) return;
  const key = auth;
  try {
    const status = await api("pulse");
    if (auth !== key) return;
    const changed = info.pending !== status.pending;
    Object.assign(info, status);
    header();
    if (changed && page==="review" && !panel.open) await render();
  } catch (error) {
    if (error.message === "unauthorized") toast(errors.unauthorized);
    else if (auth === key) $("status").textContent="连接中断";
  }
}
document.addEventListener("visibilitychange",pulse);
setInterval(pulse,15000);
