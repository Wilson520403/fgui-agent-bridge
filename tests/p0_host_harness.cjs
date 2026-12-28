// Execute the actual compiled plugin in a mocked Editor host. XML parsing uses
// Python's real XML parser, NOT the production FairyGUI XML binding (live test required).
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/p0-persistence/initial.xml'), 'utf8');
function parseXML(text) {
  const r = cp.spawnSync(process.env.PYTHON || 'python3', ['-c', `import sys,json,xml.etree.ElementTree as E
r=E.fromstring(sys.stdin.read())
def node(n): return dict(name=n.tag,attrs=n.attrib,children=[node(c) for c in n])
print(json.dumps(node(r)))`], {input:text, encoding:'utf8'});
  if (r.status) throw Error(r.stderr);
  return JSON.parse(r.stdout);
}
class XML {
  constructor(text) { this.data = typeof text === 'string' ? parseXML(text) : text; this.name=this.data.name;
  // 真机上 XML.attributes 是 C# Dictionary：JSON.stringify 得 {}，只能靠
  // GetEnumerator/MoveNext/Current 取。夹具不建这个面，xmlAttributes() 会按设计
  // 返回空字典，磁盘层断言就会「以零字段通过」——那比失败更糟。
  const self=this; const keys=Object.keys(this.data.attrs||{});
  this.attributes={get Count(){return keys.length;},
   GetEnumerator(){let i=0;return {MoveNext(){if(i>=keys.length)return false;i++;return true;},get Current(){return {key:keys[i-1],value:self.data.attrs[keys[i-1]]};}};}};
  }
  GetAttribute(k) { return this.data.attrs[k] ?? null; }
  GetNode(k) { const n=this.data.children.find(n=>n.name===k);return n ? new XML(n):null; }
  get elements() { const a=this.data.children;return {Count:a.length,get_Item:i=>new XML(a[i])}; }
  // 0.8.20 insert_text：造一个空的 <text> 元素。真机上 CreateChild 会丢弃它上面的
  // 全部属性，夹具同此语义（属性一律在建完之后补写）。
  static Create(tag) { return new XML({name:String(tag),attrs:{},children:[]}); }
}
function Color(r,g,b,a) { Object.assign(this,{r,g,b,a}); }
const results=[];
const tests=[];
let ctx,doc,objects,files,resources,saveMode,replaceMode,replaceCount;
// P9-6：外部图片（待导入源图、缩放临时文件）的像素尺寸登记表。
let imageSizes;
let createdCount,created;
let closeMode,openMode,dropOnReload,closeCount,closeUsed;
let transitions,packageItems,pkg,pkgSaveMode,dropTransitionOnReload;
let rootMaskId,rootReversedMask;
let branches,branchRoots,branchItems,branchDirectories;
let controllers,refRegistry,depRegistry;
let globalSettings;
// 打开的组件文档（url -> 文档对象）。clear_atlas_markers 用它判断包内是否有
// 打开的文档；不建模的话，「有文档却直接 Dispose 重开包」会在测试里一路绿灯。
let openDocs;
// 原生 ReplaceReferences 的调用轨迹：写侧用例要钉住「只调一次」「调的是本实例
// 查出来的那批」，否则「预览复用旧列表」这类错误在测试里看不出来。
let replaceCallCount,lastReplace;
// 真机实测：ReferenceInfo.content 是 FairyGUI.Utils.XML 元素节点，其 attributes
// 是 C# 字典（JSON.stringify 得 {}），只能靠 GetEnumerator/MoveNext/Current 取。
// 夹具照这个形态建模，否则测试会通过一个真实环境不存在的假象。
function makeXmlNode(tag,attributes){
 const pairs=Object.entries(attributes);
 let index=0;
 return {name:tag,text:'',__pairs:pairs,
  attributes:{
   get Count(){return pairs.length},
   GetEnumerator(){return {MoveNext(){if(index>=pairs.length)return false;index++;return true;},get Current(){const [k,v]=pairs[index-1];return {key:k,value:v};}};},
   GetAttribute(k){const hit=pairs.find(p=>p[0]===k);return hit?hit[1]:null;}
  }};
}
function makeDependencyQuery(){
 return {
  resultList:{Count:0,get_Item:()=>null},
  references:{Count:0,get_Item:()=>null},
  _stagedUrl:null,
  QueryReferences(project,url){
   const refs=refRegistry[url]||[];
   this._stagedUrl=url;
   this.references={Count:refs.length,get_Item:i=>Object.assign({ownerPkg:pkg,pkgId:pkg.id},refs[i])};
  },
  QueryDependencies(project,url,level){
   const entry=depRegistry[url];
   const list=(entry&&entry[level])||[];
   this.resultList={Count:list.length,get_Item:i=>list[i]};
  },
  // 真机 6.1.4 实测的语义，不是按签名想象的：
  //  · 只收新资源，old 来自本实例上 QueryReferences 已经查出来的那一批；
  //  · 没有查过就调用会抛错（跨请求复用实例时最该被抓住的那种错）；
  //  · 改的是 src/url 本身，image 的 fileName 故意不跟着改——这正是原生批量
  //    替换留下的半状态，模拟宿主不修它，测试才钉得住「验证不能宣称属性级一致」。
  ReplaceReferences(newItem){
   if(!this._stagedUrl)throw Error('ReplaceReferences without a staged QueryReferences on this instance');
   replaceCallCount++;
   const from=this._stagedUrl;
   const staged=refRegistry[from]||[];
   if(!staged.length)return;
   const target=newItem.GetURL();
   const kept=(refRegistry[target]||[]).slice();
   const value=Number(newItem.valueTypeHint||0)===1?target:newItem.id;
   const moved=staged.map(ref=>{
    const next={};
    ref.content.__pairs.forEach(([k,v])=>{next[k]=k===ref.propKey?value:v;});
    return Object.assign({},ref,{content:makeXmlNode(ref.content.name,next)});
   });
   refRegistry[from]=[];
   refRegistry[target]=kept.concat(moved);
   lastReplace={from,to:target,movedCount:moved.length};
  }
 };
}
function makeTransitionItem(targetId,type,frame){
 const it={targetId,type,frame,label:'',tween:false,easeType:'Quad',repeat:0,yoyo:false,usePath:false,pathData:'',customEaseData:'',value:{f1:0,f2:0,b1:true,b2:true,b3:false,i:0,s:'',s2:'',iu:null},prevItem:null,nextItem:null,_path:[],
  pathPoints:{get Count(){return it._path.length},get_Item:i=>it._path[i],set_Item(i,v){it._path[i]=v;}},
  AddPathPoint(x,y,near){it._path.push({pos:{x,y},curveType:'straight',smooth:false});},
  UpdateControlPoint(){},
  customEase:{points:{Clear(){},Add(){}},Update(){}}};
 return it;
}
// 真机 6.1.4：prev/next 是同一轨道（targetId+type）内的相邻关键帧，不是整张表的相邻项。
// 按全局顺序连线会让其它轨道的关键帧被误判成 tween 端点。
function relinkTransitionItems(items){
 const tracks={};
 items.forEach(it=>{const k=String(it.targetId||'')+'|'+String(it.type);(tracks[k]||(tracks[k]=[])).push(it);});
 Object.values(tracks).forEach(track=>track.forEach((it,i)=>{it.prevItem=i>0?track[i-1]:null;it.nextItem=i<track.length-1?track[i+1]:null;}));
}
// CreateKeyFrame 采样目标对象当前状态（Alpha/Rotation/XY/Size 等），不是写死默认值。
function sampleTransitionValue(target,type){
 const v={f1:0,f2:0,b1:true,b2:true,b3:false,i:0,s:'',s2:'',iu:null};
 switch(type){
  case 'Alpha': v.f1=Number(target.alpha); break;
  case 'Rotation': v.f1=Number(target.rotation||0); break;
  case 'XY': v.f1=Number(target.x||0); v.f2=Number(target.y||0); break;
  case 'Size': v.f1=Number(target.width||0); v.f2=Number(target.height||0); break;
  case 'Scale': v.f1=Number(target.scaleX==null?1:target.scaleX); v.f2=Number(target.scaleY==null?1:target.scaleY); break;
  case 'Visible': v.b1=target.visible!==false; break;
 }
 return v;
}
function makeTransition(name){
 const items=[];
 const t={name,options:0,autoPlay:false,autoPlayDelay:0,autoPlayRepeat:1,frameRate:60,playTimes:1,playing:false,_items:items,
  get maxFrame(){return items.length?Math.max(...items.map(i=>i.frame)):0;},
  items:{get Count(){return items.length},get_Item:i=>items[i]},
  CreateItem(targetId,type,frame){const it=makeTransitionItem(targetId,type,frame);items.push(it);items.sort((a,b)=>a.frame-b.frame);relinkTransitionItems(items);return it;},
  DeleteItem(it){const i=items.indexOf(it);if(i>=0)items.splice(i,1);relinkTransitionItems(items);},
  // DuplicateTransition 的浅拷贝在真机上保留轨道结构；这里逐项复制并保留 tween 标记。
  CopyFrom(source){for(const it of source._items){const c=this.CreateItem(it.targetId,it.type,it.frame);c.label=it.label;c.tween=it.tween;c.easeType=it.easeType;c.easeInOutType=it.easeInOutType;c.repeat=it.repeat;c.yoyo=it.yoyo;Object.assign(c.value,JSON.parse(JSON.stringify(it.value)));}relinkTransitionItems(items);},
  Validate(){}};
 return t;
}
function makeTransitionsCollection(list){
 return {
  items:{get Count(){return list.length},get_Item:i=>list[i]},
  GetItem:name=>list.find(t=>t.name===name)||null,
  AddItem(name){const t=makeTransition(name);list.push(t);return t;},
  RemoveItem(t){const i=list.indexOf(t);if(i>=0)list.splice(i,1);},
  Write(){return {ToXMLString:()=>'<transitions>'+serializeTransitions()+'</transitions>'};}
 };
}
// Mirrors the Editor serializer: a tween start+end pair folds into one <item>
// with startValue/endValue/duration, so the public item count matches the XML.
function serializeTransitions(){
 return transitions.map(t=>{
  const its=t._items.filter(it=>!(it.prevItem&&it.prevItem.tween&&!it.tween)).map(it=>{
   const a={time:it.frame,type:it.type,target:it.targetId};
   if(it.tween){a.tween='true';a.startValue=it.value.f1;a.endValue=it.nextItem.value.f1;a.duration=it.nextItem.frame-it.frame;}
   else a.startValue=it.value.f1;
   return `<item ${Object.entries(a).map(([k,v])=>`${k}="${v}"`).join(' ')}/>`;
  }).join('');
  return `<transition name="${t.name}" frameRate="${t.frameRate}">${its}</transition>`;
 }).join('');
}
function rebuildTransitionFromXml(node){
 const t=makeTransition(node.GetAttribute('name'));
 const frameRate=node.GetAttribute('frameRate');if(frameRate!==null)t.frameRate=Number(frameRate);
 for(let i=0;i<node.elements.Count;i++){
  const c=node.elements.get_Item(i);
  if(c.name!=='item')continue;
  const it=t.CreateItem(c.GetAttribute('target'),c.GetAttribute('type'),Number(c.GetAttribute('time')||0));
  it.value.f1=Number(c.GetAttribute('startValue')||0);
  if(c.GetAttribute('tween')==='true'){it.tween=true;const end=t.CreateItem(c.GetAttribute('target'),c.GetAttribute('type'),Number(c.GetAttribute('time')||0)+Number(c.GetAttribute('duration')||0));end.value.f1=Number(c.GetAttribute('endValue')||0);}
 }
 return t;
}
function flushFolderAtlasToDisk(){
 // 真机 6.1.4：folderAtlas 写进内存后随保存落进 package.xml，但**不读回内存**。
 // 夹具把这条链补齐——保存时把内存值并入磁盘镜像 _persistedAtlas，再把内存值清空。
 // 不建模这一步的话，「磁盘口径的幂等守卫」会在测试里通过一个真机不存在的假象：
 // 只要磁盘镜像永远是空，任何写盘动作都像是在重复施加。
 for(const it of packageItems){
  if(it.type!=='image')continue;
  const v=String(it.folderAtlas||'');
  if(v){it._persistedAtlas=v;it.folderAtlas='';}
 }
}
function serializePackageXml(){
 // 真机实测：<image atlas="alone"> 会写进 package.xml 并在后续保存中保留，
 // 但 FPackageItem.folderAtlas 重启后不读回。夹具照这个形态建模——atlas 属性
 // 从一个独立的 _persistedAtlas 读，不从内存 folderAtlas 读，否则
 // analyze_atlas_fit 的磁盘口径会在测试里通过一个真机不存在的假象。
 //
 // <publish> 的属性编码**尚未在真机上钉死**（6.1.4 的 package.xml 里它是空的
 // `<publish name=""/>`）。这里用一种平铺的占位编码，测试只断言「内存写入 →
 // 磁盘 → 重开回读」这条往返链自洽，不断言任何具体属性名——真机确认真实编码后
 // 再把 encodePublishXml 换成真实格式，那时才有资格加属性级断言。
 const ps=pkg.publishSettings;
 const attrs=encodePublishXml(ps);
 return `<packageDescription id="${pkg.id}"><resources>${packageItems.map(i=>`<${i.type} id="${i.id}" name="${i.name}" path="/" exported="${i.exported}"${i._persistedAtlas?` atlas="${i._persistedAtlas}"`:''}/>`).join('')}</resources><publish ${attrs}/></packageDescription>`;
}
function encodePublishXml(ps){
 const pairs=[];
 if(ps.path)pairs.push(`path="${ps.path}"`);
 if(ps.genCode)pairs.push('genCode="true"');
 if(ps.codePath)pairs.push(`codePath="${ps.codePath}"`);
 if(ps.branchPath)pairs.push(`branchPath="${ps.branchPath}"`);
 if(ps.useGlobalAtlasSettings===false)pairs.push('useGlobalAtlasSettings="false"');
 if(ps.excludedList.Count)pairs.push(`excluded="${listValues(ps.excludedList).join(',')}"`);
 const atlasValues=[];
 for(let i=0;i<ps.atlasList.Count;i++){
  const a=ps.atlasList.get_Item(i);
  atlasValues.push(`${a.name}:${a.packSettings.maxWidth}x${a.packSettings.maxHeight}:pad${a.packSettings.padding}${a.packSettings.rotation?':rot':''}${a.packSettings.square?':sq':''}`);
 }
 // 多个图集编码进**同一个**属性值：XML 属性名唯一，重复写 atlas= 会被后一个覆盖，
 // 那样 reload 用例就会拿着半个 atlasList 通过。
 if(atlasValues.length)pairs.push(`atlas="${atlasValues.join('|')}"`);
 return pairs.join(' ');
}
function listValues(list){const out=[];for(let i=0;i<list.Count;i++)out.push(String(list.get_Item(i)));return out;}
// 模拟「重开包 = 从 package.xml 重建内存设置」。这正是 folderAtlas 不读回的
// 同一个机制在包设置上的对应物：磁盘是唯一真相，内存必须重新解析。
function decodePublishXml(attrs){
 const ps=makePackagePublishSettings();
 if(attrs.path)ps.path=attrs.path;
 if(attrs.genCode==='true')ps.genCode=true;
 if(attrs.codePath)ps.codePath=attrs.codePath;
 if(attrs.branchPath)ps.branchPath=attrs.branchPath;
 if(attrs.useGlobalAtlasSettings==='false')ps.useGlobalAtlasSettings=false;
 if(attrs.excluded)ps.excludedList=makeCSharpList(attrs.excluded.split(','));
 for(const raw of (attrs.atlas?String(attrs.atlas).split('|'):[])){
  if(!raw)continue;
  const [name,size,flags]=raw.split(':');
  const [w,h]=String(size).split('x');
  // flags 自身也可能带 ':'（pad10:rot），所以按整段 raw 判别，别只看 flags——
  // 否则 rotation/square 会静默丢掉，reload 用例拿着半个配置通过。
  ps.atlasList.Add(makeAtlasSettings(name,{maxWidth:Number(w)||0,maxHeight:Number(h)||0,
   padding:Number(String(flags).replace(/[^0-9]/g,''))||0,
   rotation:raw.indexOf(':rot')>=0,square:raw.indexOf(':sq')>=0}));
 }
 return ps;
}
function reopenPackageFromDisk(){
 const xml=new XML(String(files['/pkg/package.xml']));
 const node=xml.GetNode('publish');
 const attrs={};
 if(node){
  const pairs=[['path'],['genCode'],['codePath'],['branchPath'],['useGlobalAtlasSettings'],['excluded'],['atlas']];
  for(const [k] of pairs){const v=node.GetAttribute(k);if(v!==null)attrs[k]=v;}
 }
 const reopened=makePackage();
 reopened.publishSettings=decodePublishXml(attrs);
 // 重开后的包重新拥有这些资源，否则 items 枚举会漏掉它们——真机重开是从磁盘
 // 重建资源表的，不会把资源留在旧对象上。
 packageItems.forEach(i=>{i.owner=reopened;});
 reopened.isReopened=true;
 return reopened;
}
function makePackageItem(name,type,ext){
 const id='it'+(packageItems.length+1);
 const file=`/pkg/${name}${ext}`;
 const it={id,name:`${name}${ext}`,type,title:name,path:'/',file,width:64,height:64,exported:true,folderAtlas:'',_asset:null,_atlasIndex:0,supportAtlas:type==='image',
  GetURL:()=>`ui://${pkg.id}${id}`,
  GetAtlasIndex(){return it._atlasIndex;},
  SetChanged(){},EnsureOpen(){},
  UnloadAsset(){it._asset=null;},
  GetAsset(){if(!(it.file in files))return null;it._asset=it._asset||{file:it.file};return it._asset;},
  UnloadAssetLabel:1};
 it.owner=pkg;
 packageItems.push(it);
 resources[it.GetURL()]=it;
 return it;
}
// 分支资源在编辑器里是独立的包条目：pkg.items 看不到，必须从分支根
// GetItemListing 枚举。夹具把 resource 登记到 project.GetItemByURL，但
// 不放进主干 packageItems，否则「主干列表混入分支资源」会在测试里通过假象。
function branchFromFolderPath(path){
 const m=/^\/:([^/]+)\/?$/.exec(String(path||''));
 return m?m[1]:'';
}
function makeBranchRoot(name){
 const root={id:`/:${name}/`,name:':branch',type:'folder',title:':branch',path:'/',branch:String(name),isBranchRoot:true,
  exported:false,file:null,folderAtlas:'',_children:[],
  get children(){return {Count:root._children.length,get_Item:i=>root._children[i]};},
  GetURL:()=>`ui://branch/${name}`};
 return root;
}
function makeBranchItem(name,type,ext,branch){
 const it=makePackageItem(name,type,ext);
 packageItems.pop();
 delete resources[it.GetURL()];
 it.id='br'+(branchItems.length+1);
 it.branch=String(branch);
 it.path=`/:${branch}/`;
 it.file=`/pkg/assets_${branch}/Fixture/${it.name}`;
 it.GetURL=()=>`ui://${pkg.id}${it.id}`;
 it.owner=pkg;
 branchItems.push(it);
 resources[it.GetURL()]=it;
 if(branchRoots[branch])branchRoots[branch]._children.push(it);
 return it;
}
function serializeBranchPackageXml(branch){
 return `<branchDescription><resources>${branchItems.filter(i=>i.branch===branch)
  .map(i=>`<${i.type} id="${i.id}" name="${i.name}" path="/" exported="${i.exported}"/>`).join('')}</resources></branchDescription>`;
}
// 发布设置夹具。字段名照 6.1.4 真实声明（GlobalPublishSettings / PublishSettings /
// AtlasSettings / PackSettings），形状不同是真实的：全局只有 AtlasSetting
// (maxSize/forceSquare/allowRotation)，包级才有 packSettings (padding/maxWidth/
// square/rotation/...)。两套形状都必须能归一化，否则「按真实约束判断」只是换名字的猜测。
function makePackSettings(over){
 const base={pot:false,mof:false,padding:0,rotation:false,minWidth:0,minHeight:0,
  maxWidth:2048,maxHeight:2048,square:false,fast:false,edgePadding:false,duplicatePadding:false,multiPage:true};
 return Object.assign(base,over||{});
}
function makeAtlasSettings(name,over){
 // 真机实测（Editor 6.1.4）：AtlasSettings.packSettings 在声明里是 public 字段，
 // 运行时却是**只读属性**，赋值抛 "Cannot assign to read only property"。
 // 夹具必须照这个形态建模，否则「替换整个 packSettings 对象」这种写法在测试里
 // 会一路绿灯，直到真机才炸。
 const pack=makePackSettings(over);
 return {name:name||'Main',compression:true,extractAlpha:true,
  get packSettings(){return pack;},
  set packSettings(v){throw new TypeError("Cannot assign to read only property 'packSettings' of object '[object Object]'");}};
}
// C# List<T> 的可用面：读用 Count/get_Item，写侧用 Clear/Add。真机上包级设置的
// atlasList / excludedList 就是这种可写 List（FPackage.publishSettings 是只读
// getter，字段本身可写），夹具不建成真数组，否则写路径会在测试里通过一个
// 真实环境不存在的假象。
function makeCSharpList(initial){
 const items=[];if(initial)initial.forEach(v=>items.push(v));
 return {get Count(){return items.length;},get_Item:i=>items[i],Clear(){items.length=0;},Add(v){items.push(v);return items.length-1;},_items:items};
}
function makePackagePublishSettings(over){
 return Object.assign({path:'',fileName:'',packageCount:2,genCode:false,codePath:'',branchPath:'',
  useGlobalAtlasSettings:true,atlasList:makeCSharpList(),excludedList:makeCSharpList()},over||{});
}
function makeGlobalPublishSettings(){
 return {path:'',branchPath:'',fileExtension:'bytes',packageCount:2,compressDesc:true,binaryFormat:true,
  jpegQuality:80,compressPNG:false,includeHighResolution:0,branchProcessing:0,seperatedAtlasForBranch:false,
  codeGeneration:{allowGenCode:true,codePath:'',classNamePrefix:'UI_',memberNamePrefix:'m_',packageName:null,
   ignoreNoname:true,getMemberByName:false,codeType:''},
  // 与 sample 工程真机读数一致（tests/reports 里的 get_publish_settings 证据）
  atlasSetting:{maxSize:2048,paging:true,sizeOption:'pot',forceSquare:false,allowRotation:false,trimImage:true}};
}
function makePackage(){
 const items=[];
 return {
  id:'fixture0',name:'Fixture',basePath:'/pkg',opened:true,_items:items,
  publishSettings:makePackagePublishSettings(),
  // The real FPackage.items enumerates the package's own resources; the previous
  // stub kept a private array nothing was ever pushed to, so it always reported
  // zero items. analyze_atlas_fit walks items directly and would silently judge
  // nothing under that stub.
  get items(){const own=packageItems.filter(i=>!i.owner||i.owner===this);return {Count:own.length,get_Item:i=>own[i]};},
  rootItem:{type:'folder',path:'/'},
  EnsureOpen(){this.opened=true;},SetChanged(){this.changed=true;},
  Dispose(){this.disposed=true;},
  Save(){if(pkgSaveMode==='throw')throw Error('disk full');if(pkgSaveMode==='stale')return;flushFolderAtlasToDisk();files['/pkg/package.xml']=serializePackageXml();
   for(const branch of branches){const manifest=`/pkg/assets_${branch}/Fixture/package_branch.xml`;if(branchDirectories.has(`/pkg/assets_${branch}/Fixture`)||manifest in files)files[manifest]=serializeBranchPackageXml(branch);}
   this.changed=false;},
  GetItemByPath(p){return p==='/'?this.rootItem:null;},
  GetItem(path){return branchRoots[String(path).replace(/^\/:([^/]+)\/$/,'$1')]||packageItems.find(i=>i.id===path)||null;},
  EnsurePathExists(p){return this.rootItem;},
  GetItemByName(folder,name){if(folder&&folder.branch)return branchItems.find(i=>i.branch===folder.branch&&(i.name===name||i.name===`${name}.png`||i.name===`${name}.xml`||i.name===`${name}.jta`))||null;
   return packageItems.find(i=>(i.name===name||i.name===`${name}.png`||i.name===`${name}.xml`||i.name===`${name}.jta`)&&i.path===folder.path)||null;},
  GetItem(id){return packageItems.find(i=>i.id===id)||branchItems.find(i=>i.id===id)||null;},
  GetItemListing(folder){const list=folder&&folder.isBranchRoot?branchItems.filter(i=>i.branch===folder.branch):packageItems.slice();return {Count:list.length,get_Item:i=>list[i]};},
  GetBranchRootItem(name){return branchRoots[String(name)]||null;},
  GetBranchPath(name){return `/pkg/assets_${name}/Fixture`;},
  CreateBranch(name){if(!branchRoots[name])branchRoots[name]=makeBranchRoot(name);if(branches.indexOf(String(name))<0)branches.push(String(name));
   branchDirectories.add(`/pkg/assets_${name}`);branchDirectories.add(`/pkg/assets_${name}/Fixture`);
   files[`/pkg/assets_${name}/Fixture/package_branch.xml`]=serializeBranchPackageXml(name);return branchRoots[name];},
  CreateFolder(name,path){const branch=branchFromFolderPath(path);const folder={id:'folder'+packageItems.length+'-'+branchItems.length,name:String(name).replace(/\/$/,''),type:'folder',title:String(name),path:path||'/',file:null,exported:false,folderAtlas:'',_children:[]};
   if(branch){folder.branch=branch;if(branchRoots[branch])branchRoots[branch]._children.push(folder);branchItems.push(folder);}else packageItems.push(folder);return folder;},
  CreateComponentItem(name,w,h,folderPath,extensionId,exported){const branch=branchFromFolderPath(folderPath);const it=branch?makeBranchItem(name,'component','.xml',branch):makePackageItem(name,'component','.xml');it.exported=exported;files[it.file]='<component/>';return it;},
  ImportResource(sourcePath,folderPath,fileName){const branch=branchFromFolderPath(folderPath);const ext=fileName.slice(fileName.lastIndexOf('.'));const it=branch?makeBranchItem(fileName.replace(/\.[^.]+$/,''),'image',ext,branch):makePackageItem(fileName.replace(/\.[^.]+$/,''),'image',ext);files[it.file]=files[sourcePath];return it;},
  UpdateResource(item,sourcePath){files[item.file]=files[sourcePath];return item;},
  CreateMovieClipItem(name,folderPath){const branch=branchFromFolderPath(folderPath);return branch?makeBranchItem(name,'movieclip','.jta',branch):makePackageItem(name,'movieclip','.jta');},
  DeleteItem(item){const i=packageItems.indexOf(item);if(i>=0)packageItems.splice(i,1);const b=branchItems.indexOf(item);if(b>=0)branchItems.splice(b,1);delete resources[item.GetURL()];delete files[item.file];}
 };
}
// The inner child of the comp1 fixture component; rebuilt on reload so the
// reopened document keeps modelling a nested component's content.
function makeInner(){
 return {id:'inner1',name:'innerLabel',objectType:'text',font:'',fontSize:12,color:new Color(1,1,1,1),align:'left',verticalAlign:'top',leading:0,letterSpacing:0,autoSize:'none',width:50,height:20,x:0,y:0,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};
}
function makeController(name,pageNames){
 const pages=pageNames.map((n,i)=>({id:String(i),name:n}));
 const c={name,_selectedIndex:0,exported:false,autoRadioGroupDepth:false,homePage:'',alias:'',homePageType:'common',parent:null,changing:false,
  get selectedIndex(){return c._selectedIndex;},set selectedIndex(v){c._selectedIndex=v;},
  get selectedPage(){return pages[c._selectedIndex]?pages[c._selectedIndex].name:'';},
  set selectedPage(n){const i=pages.findIndex(p=>p.name===n);if(i>=0)c._selectedIndex=i;},
  get selectedPageId(){return pages[c._selectedIndex]?pages[c._selectedIndex].id:'';},
  get pageCount(){return pages.length;},
  _pages:pages,
  GetPages(){return {Count:pages.length,get_Item:i=>pages[i]};},
  GetPageIds(){return {Count:pages.length,get_Item:i=>pages[i].id};},
  GetPageNames(){return {Count:pages.length,get_Item:i=>pages[i].name};},
  HasPageId:v=>pages.some(p=>p.id===String(v)),
  HasPageName:v=>pages.some(p=>p.name===String(v)),
  AddPage(n){pages.push({id:String(pages.length),name:String(n)});return pages[pages.length-1];},
  AddPageAt(n,i){const p={id:String(pages.length),name:String(n)};pages.splice(i,0,p);return p;},
  RemovePageAt(i){pages.splice(i,1);},
  SetPages(names){pages.length=0;names.forEach((n,i)=>pages.push({id:String(i),name:String(n)}));},
  SetSelectedIndex(i){c._selectedIndex=i;}};
 return c;
}
function makeRelations(){
 const r={_items:[],
  get items(){return {Count:r._items.length,get_Item:i=>r._items[i]}},
  get isEmpty(){return r._items.length===0;},
  AddItem(t,sp){const it={owner:null,target:t,sidePair:String(sp||''),desc:String(sp||'')};r._items.push(it);return it;},
  RemoveItem(it){const i=r._items.indexOf(it);if(i>=0)r._items.splice(i,1);},
  RemoveTarget(t){r._items=r._items.filter(i=>i.target!==t);},
  GetItem(t){return r._items.find(i=>i.target===t)||null;},
  HasTarget(t){return r._items.some(i=>i.target===t);},
  Reset(){r._items.length=0;},
  Write(){return new XML({name:'relations',attrs:{},children:r._items.map(i=>({name:'relation',attrs:{target:i.target?String(i.target.id||''):'',sidePair:i.sidePair},children:[]}))});}};
 return r;
}
function attachLayoutMembers(o){
 o.relations=makeRelations();
 o._gears=[];
 o.GetGear=(i,create)=>{if(!o._gears[i]&&create)o._gears[i]={controller:null,pages:[]};return o._gears[i]||null;};
 o.CheckGearDisplay=()=>{};
}

// 0.8.25 contracts observed in p8-7-creation-probe-live.json.
function attachCreationList(o, initial=[]){
 // Parsing XML resolves inherited URLs; the native items setter itself does
 // not. Passing null/empty URLs to it creates broken preview ResourceRefs.
 let data=makeCSharpList(initial.map(item=>({...item,url:item.url||o.defaultItem}))), children=[];
 Object.defineProperty(o,'items',{configurable:true,get(){return data;},set(next){data=next;children=data._items.map((item,i)=>{
  const child={id:'item'+i,name:item.name||'',objectType:'component'};
  Object.defineProperty(child,'resourceURL',{get(){if(!item.url)throw Error('unresolved preview ResourceRef');return item.url;}});return child;
 });}});
 Object.defineProperty(o,'numChildren',{configurable:true,get(){return children.length;}});
 o.GetChildAt=i=>children[i];o.items=data;
}
function makeCreationObject(kind,pos){
 const o={id:'n_ins'+(objects.length+1),name:'n'+objects.length,objectType:kind,x:pos.x,y:pos.y,width:50,height:50,
  scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',
  align:'left',verticalAlign:'top',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};
 if(kind==='loader')Object.assign(o,{url:'',fill:'none',autoSize:false,shrinkOnly:false});
 else {Object.assign(o,{layout:'column',selectionMode:'single',lineGap:0,columnGap:0,defaultItem:'',autoResizeItem:true,overflow:'scroll'});attachCreationList(o);}
 attachLayoutMembers(o);return o;
}

function setup() {
 files={'fixture.xml':fixture};imageSizes={};saveMode='normal';replaceMode='normal';replaceCount=0;
 createdCount=0;created=[];
 closeMode='normal';openMode='normal';dropOnReload=false;closeCount=0;closeUsed=[];
 transitions=[];packageItems=[];pkgSaveMode='normal';dropTransitionOnReload=false;
 rootMaskId='';rootReversedMask=false;
 branches=[];branchRoots={};branchItems=[];branchDirectories=new Set(['/pkg']);
 replaceCallCount=0;lastReplace=null;openDocs=new Map();
 controllers=[makeController('c1',['page0','page1'])];
 globalSettings=makeGlobalPublishSettings();
 pkg=makePackage();
 const resource=(id,w=64,h=64)=>({id,owner:{id:'fixture0'},type:'image',width:w,height:h,GetURL:()=>`ui://fixture0${id}`});
 resources={'ui://fixture0red':resource('red'),'ui://fixture0blue':resource('blue',128,128)};
 resources['ui://fixture0panel']={id:'panel',owner:{id:'fixture0'},type:'component',width:100,height:50,GetURL:()=>'ui://fixture0panel'};
 objects=[{id:'image1',name:'picture',objectType:'image',resourceURL:'ui://fixture0red',width:64,height:64,x:10,y:20}, {id:'loader1',name:'icon',objectType:'loader',url:'ui://fixture0red',width:64,height:64,x:80,y:20}, {id:'text1',name:'title',objectType:'text',font:'',fontSize:24,color:new Color(1,1,1,1),align:'center',verticalAlign:'middle',leading:4,letterSpacing:1,autoSize:'none',width:240,height:60,x:0,y:100}];
 for(const o of objects)Object.assign(o,{scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}});
 // 文本样式成员（真机 6.1.4 实测的成员名，见 tests/reports/p9-0-p9-1-probe-live.json）：
 // strokeSize 的缺省是 1，描边/投影色缺省是黑，投影偏移缺省 0,0。
 for(const o of objects)if(o.objectType==='text')Object.assign(o,{bold:false,italic:false,underline:false,singleLine:false,stroke:false,strokeSize:1,strokeColor:new Color(0,0,0,1),shadow:false,shadowX:0,shadowY:0,shadowColor:new Color(0,0,0,1)});
 objects.forEach(attachLayoutMembers);
 // A nested component child: its own serialized file is out of scope for this
 // document's XML stage, which is exactly what the tree verification must skip.
 objects.push({id:'comp1',name:'panel',objectType:'component',resourceURL:'ui://fixture0panel',width:100,height:50,x:200,y:200,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;},get numChildren(){return 1},GetChildAt:()=>makeInner()});
 attachLayoutMembers(objects[objects.length-1]);
 // 0.8.21：comp1 扮演「Button 扩展的组件实例」，实例级 override 写在它身上。
 attachInstanceExtension(objects[objects.length-1]);
 doc=makeDoc();
 resources['ui://fixture0component']={file:'fixture.xml',owner:{id:'fixture0'}};
 const mc={id:'mc1',name:'loop.jta',type:'movieclip',title:'loop',path:'/',file:'/pkg/mc.jta',width:64,height:64,exported:true,folderAtlas:'',owner:pkg,
  GetURL:()=>'ui://fixture0mc1',SetChanged(){},UnloadAsset(){mc._asset=null;},GetAsset(){if(!(mc.file in files))return null;mc._asset=mc._asset||{file:mc.file,animation:{frameList:{Count:0,get_Item:()=>null},fps:12,speed:1,repeatDelay:0,swing:false,frameCount:0}};return mc._asset;}};
 packageItems.push(mc);resources['ui://fixture0mc1']=mc;files['/pkg/mc.jta']='JTA';
 // 引用方所属的资源：对象 id 后缀 n3_fix01 / n4_fix01 里的 fix01 要能解析到它，
 // 而 n4_ghost 解析不到——这正是真机上「解析成功才回报」的判定依据。
 const ownerItem={id:'fix01',name:'BridgeFixture.xml',type:'component',title:'BridgeFixture',path:'/',file:'/pkg/BridgeFixture.xml',width:400,height:300,exported:true,folderAtlas:'',owner:pkg,
  GetURL:()=>'ui://fixture0fix01',SetChanged(){},EnsureOpen(){},GetAsset:()=>null,UnloadAsset(){}};
 packageItems.push(ownerItem);resources['ui://fixture0fix01']=ownerItem;
 files['/pkg/package.xml']=serializePackageXml();
 // red 被两个属性槽引用：一个宿主对象在已打开的包里（名字可解析），一个 id 后缀
 // 解析不到所属资源（必须报 null，不许编）。
 // valueType 照真机 6.1.4 的实测填：image 的 src 回报 id，loader 的 url 回报 url
 // （见 tests/reports/p8-2-live.json）。填反了会让写侧「哪些槽位带 fileName」的
 // 判定在一个真机不存在的形态上通过。image 节点还带 fileName，因为原生批量替换
 // 就是不改它——这条半状态要能被测试钉住。
 refRegistry={
  'ui://fixture0red':[
   {itemId:'mc1',propKey:'src',arrayIndex:0,valueType:0,
    content:makeXmlNode('image',{id:'n3_fix01',name:'picture',src:'red',fileName:'red.png',xy:'10,20'})},
   {itemId:'ghost1',propKey:'pages',arrayIndex:2,valueType:0,
    content:makeXmlNode('list',{id:'n4_ghost',name:'listItems',pages:'0,1,2'})}
  ],
  'ui://fixture0blue':[]
 };
 // 一个依赖项的 GetURL 会抛错：describeItem 失败时必须退回最小身份信息，
 // 不能让整条只读查询因为一个没加载完的资源失败。
 const brokenDep={id:'brk',name:'broken.png',isSource:false,analysed:true,targetPath:'/',refCount:1,content:null};
 Object.defineProperty(brokenDep,'GetURL',{get(){throw Error('asset not loaded');}});
 const redDep={item:resources['ui://fixture0red'],isSource:false,analysed:true,targetPath:'/',refCount:1,content:null};
 depRegistry={
  'ui://fixture0panel':{
   2:[redDep],
   3:[Object.assign({},redDep,{isSource:true}),redDep,Object.assign({},redDep,{item:brokenDep})]
  },
  'ui://fixture0red':{3:[]}
 };
 const docView={
  // 真机声明是 CloseDocuments(pkg) / CloseDocument(doc?) / FindDocument(url)；
  // 旧夹具按 url 建模关闭，两者都接住，才能同时服务 external reload 与新 Action。
  FindDocument(url){ return openDocs.get(String(url))||null; },
  CloseDocuments(target){ if(closeMode==='plural-throw'||closeMode==='none')throw Error('invalid arguments ... or the overload is striped by unity'); closeCount++;closeUsed.push('CloseDocuments'); if(typeof target==='string')openDocs.delete(target);else openDocs.clear(); closeAndReload(); },
  CloseDocument(url){ if(closeMode==='none')throw Error('or the overload is striped by unity'); closeCount++;closeUsed.push('CloseDocument'); if(typeof url==='string')openDocs.delete(url); closeAndReload(); },
  OpenDocument(url){ if(openMode==='throw')throw Error('open failed'); if(openMode==='null')return null; doc=makeDoc(); openDocs.set(String(url),doc); return doc; }
 };
 const app={activeDoc:doc,project:{opened:true,id:'fixture0',name:'Fixture',basePath:'/pkg',assetsPath:'/pkg',type:'Normal',allPackages:{get Count(){return 1},get_Item:()=>pkg},
  // get_publish_settings / publish 都要读这两个；缺失时前者会在 stringListToArray
  // 上抛 TypeError，于是「设置读取」这条路径在夹具里根本没被跑过。
  activeBranch:'',
  get allBranches(){return {Count:branches.length,get_Item:i=>branches[i]};},
  ScanBranches(){return false;},
  CreateBranch(name){const n=String(name);if(branches.indexOf(n)<0)branches.push(n);branchDirectories.add(`/pkg/assets_${n}`);return true;},
  GetItemByURL:url=>resources[url] || null,
  // Dispose 之后再取包返回「从磁盘重建」的实例：这是 reload 语义的真实形态，
  // 内存对象不重建就等于假装 reload 什么都没发生。
  GetPackage:id=>{if(String(id)!==pkg.id)return null;if(pkg.disposed){pkg.disposed=false;const r=reopenPackageFromDisk();pkg=r;return r;}return pkg;},
  GetPackageByName:name=>name===pkg.name?pkg:null,GetItem:(pid,id)=>packageItems.find(i=>i.id===id)||branchItems.find(i=>i.id===id)||null,GetSettings:name=>name==='Publish'?globalSettings:null,SetChanged(){},Save(){}},docView};
 ctx=vm.createContext({exports:{},CS:{FairyEditor:{App:app,FObjectType:{MOVIECLIP:'movieclip'},FPackageItemType:{IMAGE:'image',FONT:'font',SOUND:'sound',MOVIECLIP:'movieclip',FOLDER:'folder',COMPONENT:'component',GetFileType:p=>p.endsWith('.wav')||p.endsWith('.mp3')?'sound':p.endsWith('.ttf')||p.endsWith('.fnt')?'font':'image'},FTransition:{GetAllowType:()=>true},DependencyQuery:function(){return makeDependencyQuery();},BuilderUtil:{GetMD5HashFromFile:p=>{const key=String(p);if(!(key in files))throw Error('file not readable: '+key);return crypto.createHash('md5').update(Buffer.from(String(files[key]),'utf8')).digest('hex');}},AssetSizeUtil:{GetSize:p=>{const key=String(p);const item=[...packageItems,...branchItems].find(i=>i&&i.file===key);if(!(key in files)||!item)throw Error('image not readable: '+key);return {width:Number(item.width)||0,height:Number(item.height)||0,type:'png',bitDepth:8,colorType:6};}},AtlasSettings:function(){return makeAtlasSettings('');},PackSettings:function(){return makePackSettings();},ListItemData:function(){},FList:{SINGLE_COLUMN:'column',SINGLE_ROW:'row',FLOW_HZ:'flow_hz',FLOW_VT:'flow_vt',PAGINATION:'pagination'},FGroup:{HORIZONTAL:'hz',VERTICAL:'vt'},FController:function(){const c=makeController('',[]);return c;}},UnityEngine:{Application:{runInBackground:false},Color,Vector2:function(x,y){this.x=x;this.y=y;}},System:{Text:{UTF8Encoding:function(bom){this.bom=!!bom;}},IO:{File:{Exists:p=>p in files,ReadAllText:p=>String(files[p]||'').replace(/^\uFEFF/,''),ReadAllBytes:p=>{const b=Buffer.from(String(files[p]||''),'utf8');return {Length:b.length,get_Item:i=>b[i]};},WriteAllText:(p,t)=>{files[p]=String(t);}},Directory:{Exists:p=>branchDirectories.has(String(p)),GetDirectories:p=>{const prefix=String(p).replace(/\/$/,'')+'/';const found=[...branchDirectories].filter(d=>d.startsWith(prefix)&&d.slice(prefix.length).indexOf('/')<0);return {Length:found.length,get_Item:i=>found[i],GetValue:i=>found[i]};},GetFiles:()=>({Length:0,get_Item:()=>null,GetValue:()=>null}),CreateDirectory:p=>{branchDirectories.add(String(p).replace(/\/$/,''));return {};}},Path:{Combine:(...parts)=>parts.join('/'),GetFullPath:p=>p,IsPathRooted:p=>p.startsWith('/')||/^[A-Za-z]:/.test(p),GetFileName:p=>p.split('/').pop(),GetFileNameWithoutExtension:p=>p.split('/').pop().replace(/\.[^.]+$/,''),GetExtension:p=>{const i=p.lastIndexOf('.');return i<0?'':p.slice(i);}},FileInfo:function(p){const key=String(p);Object.defineProperty(this,'Length',{get(){if(!(key in files))throw Error('file not found: '+key);return Buffer.byteLength(String(files[key]),'utf8');}});},SearchOption:{}}},FairyGUI:{Utils:{XML}}},require:name=>name==='puerts'?{$promise:v=>Promise.resolve(v),$typeof:()=>({})}:{},console});
 const code=fs.readFileSync(path.join(root,'plugin/main.js'),'utf8').split('App.add_onUpdate(onUpdate);')[0];
 vm.runInContext(code,ctx);
 // P9-6：插件内缩放走编辑器自带的 FairyEditor.VImage；源图尺寸走 AssetSizeUtil。
 // 这两个 mock 是「宿主事实」的替身，不是行为断言：断言在下面的用例里。
 ctx.CS.FairyEditor.VImage={New:file=>{const key=String(file);const dims=imageSizes[key];
  if(!dims)throw Error('image not readable: '+key);
  return {width:Number(dims.width)||0,height:Number(dims.height)||0,transparent:true,bandCount:4,
   Resize(w,h){this.width=Number(w);this.height=Number(h);},
   Save(path){imageSizes[String(path)]={width:this.width,height:this.height};files[String(path)]='PNGDATA';},
   Dispose(){}};}};
 const baseGetSize=ctx.CS.FairyEditor.AssetSizeUtil.GetSize;
 ctx.CS.FairyEditor.AssetSizeUtil.GetSize=p=>{const key=String(p);
  if(key in imageSizes)return {width:Number(imageSizes[key].width)||0,height:Number(imageSizes[key].height)||0,type:'png',bitDepth:8,colorType:6};
  return baseGetSize(p);};
 ctx.CS.System.IO.Path.GetTempPath=()=>'/tmp';
 ctx.CS.System.IO.File.Delete=p=>{delete files[p];};
 const clipboardValues={objects:{sentinel:true},items:'old-items'};
 ctx.CS.FairyEditor.Clipboard={OBJECT_KEY:'objects',ITEM_KEY:'items',TIMELINE_KEY:'timeline',CONTROLLER_KEY:'controller',RELATION_PROPS_KEY:'relation',GEAR_PROPS_KEY:'gear',
  text:'previous clipboard',GetText(){return this.text;},SetText(t){this.text=t;},GetValue(k){return clipboardValues[k]??null;},SetValue(k,v){clipboardValues[k]=v;}};
 ctx.getActiveDocument=()=>doc;
 ctx.resolveObject=(_,t)=>{if(t.path==='root'||t.id==='root')return doc.content;const o=objects.find(o=>o.id===t.id);if(!o)throw Error('未找到对象 ID');return o;};
 ctx.findObjectById=(_,id)=>objects.find(o=>o.id===id)||null;
 const realDescribeObject=ctx.describeObject;
 ctx.realDescribeObject=realDescribeObject;
 ctx.describeObject=o=>({id:o.id});ctx.describeDocument=()=>({modified:doc.isModified});
}
function makeDoc(){
 const content={id:'root',name:'root',objectType:'component',resourceURL:'ui://fixture0component',transitions:makeTransitionsCollection(transitions),x:0,y:0,width:400,height:300,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',
  mask:rootMaskId?(objects.find(o=>o.id===rootMaskId)||null):null,
  reversedMask:Boolean(rootMaskId&&rootReversedMask),
  get numChildren(){return objects.length},GetChildAt:i=>objects[i],GetChild:n=>objects.find(o=>o.name===n)||null,GetChildById:id=>objects.find(o=>o.id===id)||null,
  // 0.8.20 insert_text 的宿主面：CreateChild 只造游离对象（不进 displayList、
  // 不落盘），必须再 AddChild 才进文档——真机 6.1.4 实测（p9-0-p9-1-probe-live.json B1/B2）。
  CreateChild(xml){const n=++createdCount;const o={id:`n${n}_mock`,name:`n${n}`,objectType:'text',font:'',fontSize:12,color:new Color(1,1,1,1),align:'left',verticalAlign:'top',leading:0,letterSpacing:0,autoSize:'both',width:0,height:0,x:0,y:0,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',
   bold:false,italic:false,underline:false,singleLine:false,stroke:false,strokeSize:1,strokeColor:new Color(0,0,0,1),shadow:false,shadowX:0,shadowY:0,shadowColor:new Color(0,0,0,1),
   docElement:null,_created:true,GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};
   attachLayoutMembers(o);created.push(o);return o;},
  AddChild(o){objects.push(o);return o;},
  get controllers(){return {Count:controllers.length,get_Item:i=>controllers[i]}},
  GetController:n=>controllers.find(c=>c.name===n)||null,
  AddController(c){controllers.push(c);return c;},
  RemoveController(c){const i=controllers.indexOf(c);if(i>=0)controllers.splice(i,1);}};
 const d={content,
  _selection:[],
  GetSelection(){return makeCSharpList(this._selection);},
  UnselectAll(){this._selection=[];},
  Serialize(){return new XML(serialize());},
  CreateGroup(){
   const members=objects.filter(o=>this._selection.includes(o));
   const group={...objects[0],id:'group_new',name:'group_new',objectType:'group',groupId:'',resourceURL:null};
   for(const o of members)o.groupId=group.id;
   objects=objects.filter(o=>!members.includes(o)).concat(members,[group]);this._selection=[group];this.isModified=true;
  },
  CopySelection(){ctx.CS.FairyEditor.Clipboard.SetValue('objects',this._selection.slice());},
  Paste(){const source=ctx.CS.FairyEditor.Clipboard.GetValue('objects')[0];const copy={...source,id:'copy_new'};if(source.objectType==='component'){const node=parseXML(serialize()).children.find(n=>n.name==='displayList').children.find(n=>n.attrs.id===source.id);attachInstanceExtension(copy,node);}objects.push(copy);this._selection=[copy];this.isModified=true;},
  AdjustDepth(index){const o=this._selection[0];objects.splice(objects.indexOf(o),1);objects.splice(index,0,o);this.isModified=true;},
  docURL:'ui://fixture0component',dead:false,
  packageItem:{id:'component0',name:'component',branch:''},
  timelineMode:false,editingTransition:null,head:0,
  EnterTimelineMode(name){const t=transitions.find(x=>x.name===name);if(!t)throw Error('未找到 Transition：'+name);this.editingTransition=t;this.timelineMode=true;},
  ExitTimelineMode(){this.timelineMode=false;this.editingTransition=null;},
  CreateKeyFrame(target,type){
   if(!this.timelineMode||!this.editingTransition)throw Error('CreateKeyFrame 需要时间轴模式');
   const targetId=target===content?'':String((target&&target.id)||'');
   const item=this.editingTransition.CreateItem(targetId,type,Number(this.head)||0);
   item.value=sampleTransitionValue(target,type);
   return item;
  },
  SetKeyFrameProperty(item,prop,value){
   const transition=this.editingTransition;
   if(!transition||transition._items.indexOf(item)<0)throw Error('SetKeyFrameProperty 需要目标所在的时间轴');
   if(prop==='frame'){item.frame=Number(value);transition._items.sort((a,b)=>a.frame-b.frame);relinkTransitionItems(transition._items);}
   else if(prop==='label')item.label=String(value);
   else if(prop==='tween'){
    // 真机：没有后继关键帧时 tween 不成立，也不会凭空造出端点。
    const track=transition._items.filter(x=>x.targetId===item.targetId&&x.type===item.type);
    const index=track.indexOf(item);
    item.tween=Boolean(value)&&index>=0&&index<track.length-1;
    relinkTransitionItems(transition._items);
   }
   else if(prop==='easeType'||prop==='easeInOutType'||prop==='repeat'||prop==='yoyo')item[prop]=value;
   else throw Error('不支持的 keyframe 属性：'+prop);
  },
  SetTransitionProperty(trans,prop,value){
   if(prop!=='name')throw Error('不支持的 transition 属性：'+prop);
   const name=String(value);
   if(transitions.some(t=>t!==trans&&t.name===name))throw Error('Transition 已存在：'+name);
   trans.name=name;
  },
  DuplicateTransition(name,newName){
   const source=transitions.find(t=>t.name===name);
   if(!source)throw Error('未找到 Transition：'+name);
   // 6.1.4 实测：第二个参数在运行时被忽略，副本名称落成 null。
   const copy=makeTransition(newName===undefined?('t'+transitions.length):null);
   copy.options=source.options;copy.autoPlay=source.autoPlay;copy.autoPlayDelay=source.autoPlayDelay;
   copy.autoPlayRepeat=source.autoPlayRepeat;copy.frameRate=source.frameRate;copy.playTimes=source.playTimes;
   copy.CopyFrom(source);
   transitions.push(copy);
   return copy;
  },
  history:{CanUndo:()=>false,CanRedo:()=>false,GetPendingList:()=>({Count:0})},
  SetModified(v){this.isModified=v;},RefreshInspectors(){},RefreshTransition(){},SetSelection(o){this.selected=o;this._selection=[o];},SelectObject(o){if(!this._selection.includes(o))this._selection.push(o);},
  UpdateTransitions(xml){transitions.length=0;for(let i=0;i<xml.elements.Count;i++){const c=xml.elements.get_Item(i);if(c.name==='transition')transitions.push(rebuildTransitionFromXml(c));}},
  ReplaceSelection(url){replaceCount++;if(replaceMode==='ignore')return;const i=objects.indexOf(this.selected);objects[i]={...this.selected,resourceURL:url};},
  InsertObject(url,pos,idx){if(url==='text'){const o=content.CreateChild(XML.Create('text'));o.docElement={};objects.push(o);this._selection=[o];this.isModified=true;return o;}if(url==='loader'||url==='list'){const o=makeCreationObject(url,pos);objects.push(o);this._selection=[o];this.isModified=true;return o;}const res=resources[url];const o={id:'n_ins'+(objects.length+1),name:'',objectType:(res&&res.type)||'image',resourceURL:url,x:pos.x,y:pos.y,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};if(idx>=0&&idx<=objects.length)objects.splice(idx,0,o);else objects.push(o);return o;},
  RemoveObject(o){const i=objects.indexOf(o);if(i>=0)objects.splice(i,1);},
  Save(){if(saveMode==='throw')throw Error('disk full');if(saveMode==='dirty')return;if(saveMode!=='stale')files['fixture.xml']=serialize();this.isModified=false;}};
 let modified=false;
 // A closed document must not answer reads: it is how the suite proves the
 // implementation stopped touching the pre-close handle.
 Object.defineProperty(d,'isModified',{get(){if(d.dead)throw Error('已关闭的文档句柄');return modified;},set(v){if(d.dead)throw Error('已关闭的文档句柄');modified=v;}});
 return d;
}
function closeAndReload(){
 const victim=doc; victim.dead=true;
 reloadFromDisk();
}
function hexToColor(hex){
 const h=String(hex||'#ffffff').replace('#','');const n=i=>parseInt(h.substr(i*2,2),16)/255;
 return new Color(n(0),n(1),n(2),h.length>=8?n(3):1);
}
// Rebuilds the in-memory model from the on-disk XML, the way a real Editor
// reload does. A write that never reached disk therefore cannot appear here,
// which is exactly what the reload stage is supposed to detect.
function reloadFromDisk(){
 const parsed=parseXML(files['fixture.xml']);
 rootMaskId=parsed.attrs&&parsed.attrs.mask?String(parsed.attrs.mask):'';
 rootReversedMask=Boolean(rootMaskId&&parsed.attrs&&parsed.attrs.reversedMask==='true');
 controllers.length=0;
 for(const n of parsed.children.filter(c=>c.name==='controller')){
  const c=makeController(n.attrs.name,(n.attrs.pages||'').split(',').filter((s,i)=>i%2===1));
  if(n.attrs.selected!==undefined)c._selectedIndex=Number(n.attrs.selected);
  controllers.push(c);
 }
 const list=parsed.children.find(n=>n.name==='displayList');
 objects=(list?list.children:[]).map(n=>{
  const a=n.attrs;
  const xy=(a.xy||'0,0').split(',').map(Number),size=(a.size||'0,0').split(',').map(Number);
  const scale=(a.scale||'1,1').split(',').map(Number);
  const o={id:a.id,name:a.name,groupId:a.group||'',x:xy[0],y:xy[1],width:size[0],height:size[1],scaleX:scale[0],scaleY:scale[1]??scale[0],rotation:Number(a.rotation||0),alpha:Number(a.alpha||1),visible:a.visible!=='false',touchable:a.touchable!=='false',grayed:a.grayed==='true',text:a.text??a.title??'',icon:a.icon||'',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};
  if(n.name==='image'){o.objectType='image';o.resourceURL='ui://fixture0'+a.src;}
  if(n.name==='component'){o.objectType='component';o.resourceURL='ui://fixture0'+a.src;if(a.src==='panel'){o.numChildren=1;o.GetChildAt=()=>makeInner();}else o.numChildren=0;attachInstanceExtension(o,n);}
  if(n.name==='loader'){Object.assign(o,{objectType:'loader',url:a.url||'',fill:a.fill||'none',autoSize:a.autoSize==='true',shrinkOnly:a.shrinkOnly==='true',align:a.align||'left',verticalAlign:a.vAlign||'top'});}
  if(n.name==='text'){const off=(a.shadowOffset||'0,0').split(',').map(Number);
   Object.assign(o,{objectType:'text',font:a.font||'',fontSize:Number(a.fontSize||0),color:hexToColor(a.color),align:a.align||'left',verticalAlign:a.vAlign||'top',leading:Number(a.leading||0),letterSpacing:Number(a.letterSpacing||0),autoSize:a.autoSize||'none',
    bold:a.bold==='true',italic:a.italic==='true',underline:a.underline==='true',singleLine:a.singleLine==='true',
    stroke:a.strokeSize!==undefined&&Number(a.strokeSize)>0,strokeSize:a.strokeSize!==undefined?Number(a.strokeSize):1,strokeColor:hexToColor(a.strokeColor||'#000000'),
    shadow:!!a.shadowOffset&&a.shadowOffset!=='0,0',shadowX:off[0]||0,shadowY:off[1]||0,shadowColor:hexToColor(a.shadowColor||'#000000')});}
  if(n.name==='list'){Object.assign(o,{objectType:'list',layout:a.layout||'column',selectionMode:a.selectionMode||'single',lineGap:Number(a.lineGap||0),columnGap:Number(a.colGap||0),defaultItem:a.defaultItem||'',autoResizeItem:a.autoItemSize===undefined?['column','row'].includes(a.layout||'column'):a.autoItemSize==='true',align:a.align||'none',verticalAlign:a.vAlign||'none',selectionController:a.selectionController||'',foldInvisibleItems:a.foldInvisibleItems==='true',clearOnPublish:a.autoClearItems==='true',scrollItemToViewOnClick:a.scrollItemToViewOnClick==='true',overflow:a.overflow||'visible',marginStr:a.margin||'0,0,0,0',numChildren:0,GetChildAt:()=>null});attachCreationList(o,n.children.filter(c=>c.name==='item').map(c=>({...c.attrs})));}
  if(n.name==='group'){Object.assign(o,{objectType:'group',advanced:a.advanced==='true',layout:a.layout||'',lineGap:Number(a.lineGap||0),columnGap:Number(a.colGap||0),excludeInvisibles:a.excludeInvisibles==='true',mainGridMinSize:Number(a.gridMinSize||0),mainGridIndex:Number(a.gridIndex||0),autoSizeDisabled:a.autoSizeDisabled==='true',collapsed:a.collapsed==='true'});}
  attachLayoutMembers(o);
  for(const c of n.children){
   if(c.name==='relation')o.relations._items.push({owner:o,target:c.attrs.target?{id:c.attrs.target}:null,sidePair:c.attrs.sidePair||'',desc:c.attrs.sidePair||''});
   if(c.name==='gearDisplay'){const g={controller:controllers.find(x=>x.name===c.attrs.controller)||null,pages:(c.attrs.pages||'').split(',').filter(s=>s.length)};o._gears[0]=g;}
  }
  return o;
 });
 // Models an attribute the Editor silently drops when parsing: disk XML is
 // correct but the reloaded object is not. Only a real round-trip catches this.
 if(dropOnReload)for(const o of objects)if(o.id==='text1')o.fontSize=24;
 transitions.length=0;
 if(!dropTransitionOnReload)for(const n of parsed.children.filter(c=>c.name==='transition'))transitions.push(rebuildTransitionFromXml(new XML(n)));
}
// Mirrors FairyGUI's serializer: attributes still at their default are omitted
// from XML entirely. The previous version always wrote them, which let a
// default-valued assertion pass for the wrong reason.
const TEXT_DEFAULTS={font:'',fontSize:12,color:'#FFFFFF',align:'left',vAlign:'top',leading:0,letterSpacing:0,autoSize:'none'};
function omitDefaults(a){
 for(const [k,d] of Object.entries(TEXT_DEFAULTS)) if(a[k]===d||String(a[k])===String(d)) delete a[k];
 return a;
}
// 0.8.21 实例级 override：夹具里的 comp1 扮演「Button 扩展的组件实例」。
// 语义按真机 6.1.4 探针建模（tests/reports/p9-2-override-probe-live.json）：
//   · 实例自己有 docElement，内部子对象没有；
//   · SetExtensionProperty 是唯一入口，而且它自己会把文档置脏
//     （对象模型直写扩展成员不会置脏，save 会静默跳过——P8-0 老坑）；
//   · titleColor/titleFontSize 是「开关 + 参数」结构，不置 ...Set 标志就不落盘；
//   · 落盘形态是实例节点里的扩展子节点 <Button title="..."/>。
function attachInstanceExtension(o,node){
 const ext={_type:'Button',extentionId:'Button',title:'',text:'',icon:'',selectedTitle:'',selectedIcon:'',
  titleColor:new Color(1,1,1,1),titleFontSize:0,titleColorSet:false,titleFontSizeSet:false,_override:{}};
 o.extention=ext;
 o.docElement={isValid:true,
  // 真机 DocElement 同时有 SetProperty 与 SetExtensionProperty；这里给一个够用的最小面。
  SetProperty(prop,value){if(prop in ext)ext[prop]=value;else o[prop]=value;},
  SetExtensionProperty(prop,value){
  if(prop==='title'){ext.title=String(value);ext.text=ext.title;ext._override.title=ext.title;}
  else if(prop==='text'){ext.text=String(value);ext.title=ext.text;ext._override.title=ext.title;}
  else if(prop==='icon'){ext.icon=String(value);ext._override.icon=ext.icon;}
  else if(prop==='selectedTitle'){ext.selectedTitle=String(value);ext._override.selectedTitle=ext.selectedTitle;}
  else if(prop==='selectedIcon'){ext.selectedIcon=String(value);ext._override.selectedIcon=ext.selectedIcon;}
  else if(prop==='titleColor'){ext.titleColor=value;ext._override.titleColor=value;}
  else if(prop==='titleColorSet'){ext.titleColorSet=Boolean(value);}
  else if(prop==='titleFontSize'){ext.titleFontSize=Number(value);ext._override.titleFontSize=ext.titleFontSize;}
  else if(prop==='titleFontSizeSet'){ext.titleFontSizeSet=Boolean(value);}
  else throw Error('not exists in FairyEditor.FButton: '+prop);
  doc.SetModified(true);
 }};
 // 从磁盘读回既有 override：真机重开文档后覆盖仍在。
 for(const c of (node&&node.children||[])){
  if(c.name!=='Button')continue;
  const a=c.attrs||{};
  if(a.title!==undefined){ext.title=a.title;ext.text=a.title;ext._override.title=a.title;}
  if(a.icon!==undefined){ext.icon=a.icon;ext._override.icon=a.icon;}
  if(a.selectedTitle!==undefined){ext.selectedTitle=a.selectedTitle;ext._override.selectedTitle=a.selectedTitle;}
  if(a.selectedIcon!==undefined){ext.selectedIcon=a.selectedIcon;ext._override.selectedIcon=a.selectedIcon;}
  if(a.titleColor!==undefined){ext.titleColor=hexToColor(a.titleColor);ext.titleColorSet=true;ext._override.titleColor=ext.titleColor;}
  if(a.titleFontSize!==undefined){ext.titleFontSize=Number(a.titleFontSize);ext.titleFontSizeSet=true;ext._override.titleFontSize=ext.titleFontSize;}
 }
}
function serialize() {
 const esc=v=>String(v).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
 const ctrlXml=controllers.map(c=>`<controller name="${esc(c.name)}" pages="${c._pages.map(p=>`${p.id},${p.name}`).join(',')}" selected="${c._selectedIndex}"/>`).join('');
 const maskId=doc&&doc.content&&doc.content.mask&&doc.content.mask.id?String(doc.content.mask.id):'';
 const maskAttrs=(maskId?` mask="${esc(maskId)}"`:'')+(maskId&&doc&&doc.content&&doc.content.reversedMask?' reversedMask="true"':'');
 return `<component size="400,300"${maskAttrs}>`+ctrlXml+'<displayList>'+objects.map(o=>{
 const a={id:o.id,name:o.name,xy:`${o.x},${o.y}`,size:`${o.width},${o.height}`};
 if(o.groupId)a.group=o.groupId;
 if(o.scaleX!==1||o.scaleY!==1)a.scale=`${o.scaleX},${o.scaleY}`;
 if(o.rotation)a.rotation=o.rotation;
 if(o.alpha!==1)a.alpha=o.alpha;
 if(o.visible===false)a.visible='false';
 if(o.touchable===false)a.touchable='false';
 if(o.grayed===true)a.grayed='true';
 if(o.text)a[o.objectType==='text'?'text':'title']=o.text;
 if(o.icon)a.icon=o.icon;
 if(o.objectType==='image')a.src=o.resourceURL.slice('ui://fixture0'.length);
 if(o.objectType==='component')a.src=o.resourceURL.slice('ui://fixture0'.length);
 if(o.objectType==='loader'){if(o.url)a.url=o.url;if(o.fill&&o.fill!=='none')a.fill=o.fill;if(o.autoSize)a.autoSize='true';if(o.shrinkOnly)a.shrinkOnly='true';if(o.align&&o.align!=='left')a.align=o.align;if(o.verticalAlign&&o.verticalAlign!=='top')a.vAlign=o.verticalAlign;}
 if(o.objectType==='text'){Object.assign(a,{font:o.font,fontSize:o.fontSize,color:ctx.colorHex(o.color),align:o.align,vAlign:o.verticalAlign,leading:o.leading,letterSpacing:o.letterSpacing,autoSize:o.autoSize});omitDefaults(a);
  // 新建节点的 autoSize 缺省是 both（真机 6.1.4 实测），所以 autoSize=none 要显式写出；
  // 已有节点的缺省是 none，按缺省省略。
  if(o._created&&o.autoSize&&o.autoSize!=='both')a.autoSize=o.autoSize;
  // 0.8.20：字重与描边/投影（属性名由真机 6.1.4 钉死，见 p9-0-p9-1-probe-live.json）
  if(o.bold)a.bold='true';
  if(o.italic)a.italic='true';
  if(o.underline)a.underline='true';
  if(o.singleLine)a.singleLine='true';
  if(o.stroke&&o.strokeSize!==undefined){a.strokeSize=String(o.strokeSize);if(o.strokeColor)a.strokeColor=ctx.colorHex(o.strokeColor);}
  if(o.shadow&&(Number(o.shadowX)||Number(o.shadowY))){a.shadowOffset=`${Number(o.shadowX)||0},${Number(o.shadowY)||0}`;if(o.shadowColor)a.shadowColor=ctx.colorHex(o.shadowColor);}
 }
 if(o.objectType==='list'){
  if(o.layout&&o.layout!=='column')a.layout=o.layout;
  if(o.selectionMode&&o.selectionMode!=='single')a.selectionMode=o.selectionMode;
  if(o.lineGap)a.lineGap=o.lineGap;
  if(o.columnGap)a.colGap=o.columnGap;
  if(o.defaultItem)a.defaultItem=o.defaultItem;
  if(o.items){const def=['column','row'].includes(o.layout||'column');if(Boolean(o.autoResizeItem)!==def)a.autoItemSize=String(Boolean(o.autoResizeItem));}else if(o.autoResizeItem)a.autoItemSize='true';
  a.align=o.align||'none';a.vAlign=o.verticalAlign||'none';
  if(o.selectionController)a.selectionController=o.selectionController;
  if(o.foldInvisibleItems)a.foldInvisibleItems='true';
  if(o.clearOnPublish)a.autoClearItems='true';
  if(o.scrollItemToViewOnClick)a.scrollItemToViewOnClick='true';
  if(o.overflow&&o.overflow!=='visible')a.overflow=o.overflow;
  if(o.marginStr&&o.marginStr!=='0,0,0,0')a.margin=o.marginStr;
 }
 if(o.objectType==='group'){
  if(o.advanced)a.advanced='true';
  if(o.layout)a.layout=o.layout;
  if(o.lineGap)a.lineGap=o.lineGap;
  if(o.columnGap)a.colGap=o.columnGap;
  if(o.excludeInvisibles)a.excludeInvisibles='true';
  if(o.autoSizeDisabled)a.autoSizeDisabled='true';
  if(o.collapsed)a.collapsed='true';
 }
 const attrs=Object.entries(a).map(([k,v])=>`${k}="${esc(v)}"`).join(' ');
 const children=[];
 if(o.objectType==='list'&&o.items)for(let i=0;i<o.items.Count;i++){const entry=o.items.get_Item(i);const attrs=[];for(const k of ['url','title','icon','name','selectedTitle','selectedIcon'])if(entry[k]&&(k!=='url'||entry[k]!==o.defaultItem))attrs.push(`${k}="${esc(entry[k])}"`);children.push(`<item ${attrs.join(' ')}/> `);}
 const relItems=o.relations&&o.relations._items||[];
 for(const r of relItems)children.push(`<relation target="${r.target?esc(String(r.target.id||'')):''}" sidePair="${esc(r.sidePair||'')}"/>`);
 const gear=o._gears&&o._gears[0];
 if(gear&&gear.controller)children.push(`<gearDisplay controller="${esc(gear.controller.name)}" pages="${(gear.pages||[]).join(',')}"/>`);
 // 0.8.21：实例级 override 落盘成实例节点里的扩展子节点
 if(o.objectType==='component'&&o.extention){
  const ov=o.extention._override||{};const oa=[];
  if(ov.title!==undefined)oa.push(`title="${esc(ov.title)}"`);
  if(ov.icon!==undefined)oa.push(`icon="${esc(ov.icon)}"`);
  if(ov.selectedTitle!==undefined)oa.push(`selectedTitle="${esc(ov.selectedTitle)}"`);
  if(ov.selectedIcon!==undefined)oa.push(`selectedIcon="${esc(ov.selectedIcon)}"`);
  if(ov.titleColor!==undefined)oa.push(`titleColor="${ctx.colorHex(ov.titleColor)}"`);
  if(ov.titleFontSize!==undefined)oa.push(`titleFontSize="${Number(ov.titleFontSize)}"`);
  if(oa.length)children.push(`<${o.extention._type} ${oa.join(' ')}/>`);
 }
 return children.length?`<${o.objectType} ${attrs}>${children.join('')}</${o.objectType}>`:`<${o.objectType} ${attrs}/>`;
 }).join('')+'</displayList>'+serializeTransitions()+'</component>';
}
function test(name,run){tests.push({name,run});}
const replace=(id,extra={})=>ctx.replaceObjectResource({target:{id},resourceURL:'ui://fixture0blue',save:true,...extra});
const text=(extra={})=>ctx.setTextStyle({target:{id:'text1'},style:{fontSize:40,color:'#00ffBA',lineGap:8},save:true,...extra});
// vm 上下文里的对象原型与测试域不同，assert.deepEqual 会判「结构相同但不是同一个原型」。
// 跨 realm 比较前先拍平成普通对象。
const plain=v=>JSON.parse(JSON.stringify(v));
function rejects(fn,code,stage){assert.throws(fn,e=>(!code||e.code===code)&&(!stage||e.details?.stage===stage));}
test('Image replacement resolves new object and preserves ID/name/size',()=>{const old=objects[0];const r=replace('image1');assert.notEqual(old,objects[0]);assert.equal(r.persisted,true);assert.equal(r.after.width,64);assert.equal(r.verification.xml.resourceURL,'ui://fixture0blue');});
test('Loader remains Loader and URL is persisted',()=>{const r=replace('loader1');assert.equal(r.verification.xml.type,'loader');assert.equal(r.persisted,true);assert.equal(replaceCount,0);});
test('Text color/font size/line gap round trip',()=>{const r=text();assert.equal(r.persisted,true);assert.equal(r.after.lineGap,8);assert.equal(r.verification.xml.color,'#00FFBA');});
test('Unsaved writes never claim disk persistence',()=>{const r=text({save:false});assert.equal(r.saved,false);assert.equal(r.persisted,false);assert.equal(r.verification.xmlReadback,false);assert.equal(files['fixture.xml'],fixture);});
test('verify=false still checks Editor but never claims persistence',()=>{const r=replace('loader1',{verify:false});assert.equal(r.saved,true);assert.equal(r.persisted,false);assert.equal(r.verification.xmlReadback,false);});
test('Save throws',()=>{saveMode='throw';rejects(()=>text(),'persistence_failed','save');});
test('Save returns but remains dirty',()=>{saveMode='dirty';rejects(()=>text(),'persistence_failed','save');});
test('Save reports clean but stale XML fails with differences',()=>{saveMode='stale';assert.throws(()=>text(),e=>e.code==='persistence_failed'&&e.details.differences.some(d=>d.property==='fontSize'&&d.actual===24));});
test('Editor ignored replacement is not masked by input URL',()=>{replaceMode='ignore';rejects(()=>replace('image1'),'editor_rejected','editor');});
test('Invalid resource is rejected before mutation',()=>{assert.throws(()=>replace('image1',{resourceURL:'ui://missing'}));assert.equal(replaceCount,0);assert.equal(doc.isModified,false);});
test('Unsupported resource type rejected before mutation',()=>{resources['ui://fixture0blue'].type='font';rejects(()=>replace('image1'),'invalid_argument','input');assert.equal(replaceCount,0);});
test('Missing target rejected before save',()=>{assert.throws(()=>replace('missing'));assert.equal(files['fixture.xml'],fixture);});
test('Repeated Image replacement does not recreate objects',()=>{replace('image1');const disk=files['fixture.xml'];replace('image1');assert.equal(replaceCount,1);assert.equal(objects.length,4);assert.equal(files['fixture.xml'],disk);});
test('Read-only verify compares expected Editor and disk',()=>{const r=ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24,lineGap:4,color:'#ffffff'}});assert.equal(r.persisted,true);assert.equal(r.verification.externalReload,false);assert.equal(doc.isModified,false);});
test('Wrong expected value returns editor failure',()=>rejects(()=>ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:99}}),'editor_rejected','editor'));
test('No expected value is a snapshot, not verification',()=>{const r=ctx.verifyDocument({});assert.equal(r.persisted,false);assert.equal(r.verification.editorReadback,false);});
test('Editor-only verification does not claim persistence',()=>{const r=ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24},readXml:false});assert.equal(r.persisted,false);});
test('Unknown property rejected before partial text mutation',()=>{rejects(()=>text({style:{fontSize:40,typo:8}}),'unsupported_property','input');assert.equal(objects[2].fontSize,24);});
test('Invalid text numeric type rejected before mutation',()=>{rejects(()=>text({style:{fontSize:'40'}}),'invalid_argument','input');assert.equal(objects[2].fontSize,24);});
// ---- 0.8.20：文本样式补全（bold/italic/underline/strokeSize/shadowOffset）与 insert_text ----
// 属性名不是猜的：描边宽度是 strokeSize、投影偏移是 shadowOffset="x,y"，
// 依据 tests/reports/p9-0-p9-1-probe-live.json（真机 6.1.4）。
test('bold/italic/underline are written as XML attributes and dropped when false',()=>{
 const r=ctx.setTextStyle({target:{id:'text1'},style:{bold:true,italic:true,underline:true},save:true});
 assert.equal(r.persisted,true);
 assert.equal(r.verification.xml.bold,true);
 assert.equal(r.verification.xml.italic,true);
 assert.equal(r.verification.xml.underline,true);
 assert.match(files['fixture.xml'],/bold="true"/);
 ctx.setTextStyle({target:{id:'text1'},style:{bold:false},save:true});
 assert.doesNotMatch(files['fixture.xml'],/bold="true"/);
});
test('stroke width and color persist under the real attribute names',()=>{
 const r=ctx.setTextStyle({target:{id:'text1'},style:{strokeSize:3,strokeColor:'#FF0000'},save:true});
 assert.equal(r.persisted,true);
 assert.equal(r.verification.xml.strokeSize,3);
 assert.equal(r.verification.xml.strokeColor,'#FF0000');
 assert.match(files['fixture.xml'],/strokeSize="3"/);
});
test('shadow offset persists as "x,y" and implies the shadow switch',()=>{
 const r=ctx.setTextStyle({target:{id:'text1'},style:{shadowX:1,shadowY:2,shadowColor:'#00FF00'},save:true});
 assert.equal(r.persisted,true);
 assert.equal(r.verification.xml.shadowX,1);
 assert.equal(r.verification.xml.shadowY,2);
 assert.match(files['fixture.xml'],/shadowOffset="1,2"/);
 assert.equal(objects[2].shadow,true);
});
test('shadow=false with an offset is rejected before any mutation',()=>{
 rejects(()=>ctx.setTextStyle({target:{id:'text1'},style:{shadow:false,shadowX:1},save:true}),'invalid_argument','input');
 assert.equal(objects[2].shadowX,0);
});
test('non-boolean bold is rejected before mutation',()=>{
 rejects(()=>ctx.setTextStyle({target:{id:'text1'},style:{bold:'yes'},save:true}),'invalid_argument','input');
 assert.equal(objects[2].bold,false);
});
test('insert_text creates a text node that lands in the display list and the XML',()=>{
 const before=objects.length;
 const r=ctx.insertText({text:'Hello',x:12,y:24,name:'greeting',style:{fontSize:28,color:'#FFCC00',width:160,height:40},save:true});
 assert.equal(r.persisted,true);
 assert.equal(objects.length,before+1);
 assert.equal(r.inserted.name,'greeting');
 assert.match(files['fixture.xml'],/name="greeting"/);
 assert.match(files['fixture.xml'],/text="Hello"/);
 assert.match(files['fixture.xml'],/fontSize="28"/);
});
test('insert_text turns autoSize off when explicit dimensions are given',()=>{
 ctx.insertText({text:'Sized',x:0,y:0,style:{width:200,height:50},save:true});
 assert.match(files['fixture.xml'],/autoSize="none"/);
});
test('insert_text writes the new-style attributes too',()=>{
 ctx.insertText({text:'Styled',x:0,y:0,style:{bold:true,strokeSize:2,strokeColor:'#FF0000',shadowX:1,shadowY:1},save:true});
 assert.match(files['fixture.xml'],/bold="true"/);
 assert.match(files['fixture.xml'],/strokeSize="2"/);
 assert.match(files['fixture.xml'],/shadowOffset="1,1"/);
});
test('insert_text round-trips native vertical alignment and leading aliases',()=>{
 const style={fontSize:28,vAlign:'middle',lineGap:8,width:160,height:60};
 const r=ctx.insertText({text:'Two Lines',style,save:true,externalReload:true});
 assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values.vAlign,'middle');
 assert.equal(r.verification.reload.values.lineGap,8);
 assert.match(files['fixture.xml'],/vAlign="middle"/);assert.match(files['fixture.xml'],/leading="8"/);
 assert.equal(style.autoSize,undefined,'caller style must not be mutated');
});
test('insert_text explicit size wins over autoSize and color-only outline is enabled',()=>{
 const r=ctx.insertText({text:'Sized',style:{fontSize:28,width:160,height:40,autoSize:'both',strokeColor:'#ff00aa'},save:true});
 assert.equal(r.verification.xml.autoSize,'none');assert.equal(r.verification.xml.strokeColor,'#FF00AA');
 assert.equal(objects.at(-1).stroke,true);
});
test('insert_text rejects invalid styles before creating any node',()=>{
 const cases=[[], 'bad', {vAlign:'center'}, {lineGap:'8'}, {bold:'true'}, {strokeColor:'wrong'},
  {font:'ui://fixture0red'}, {unknown:1}, {x:9}, {shadow:false,shadowY:2}, {fontSize:Infinity}];
 for(const style of cases){const before=serialize();const createdBefore=createdCount;
  assert.throws(()=>ctx.insertText({text:'Invalid',style,save:true}));
  assert.equal(serialize(),before);assert.equal(createdCount,createdBefore);assert.equal(doc.isModified,false);
 }
});
test('insert_text readback failure removes only the new node and preserves prior dirty work',()=>{
 objects[2].text='Unsaved existing text';doc.SetModified(true);doc.SelectObject(objects[2]);
 const before=serialize(),selected=doc._selection[0].id;
 const original=doc.content.CreateChild;doc.content.CreateChild=function(...args){const o=original.apply(this,args);
  Object.defineProperty(o,'verticalAlign',{get:()=> 'top',set(){}});return o;};
 assert.throws(()=>ctx.insertText({text:'Rejected',style:{fontSize:28,vAlign:'middle'},save:true}),e=>
  e.code==='editor_rejected'&&e.details.rolledBack===true&&e.details.mutationMayHaveOccurred===false&&
  e.details.differences.some(d=>d.property==='vAlign'&&d.actual==='top'));
 assert.equal(serialize(),before);assert.equal(doc.isModified,true);assert.equal(doc._selection[0].id,selected);
 assert.equal(files['fixture.xml'],fixture);
});
test('insert_text assignment failure cleans up and a later request succeeds',()=>{
 const original=doc.content.CreateChild;doc.content.CreateChild=function(...args){const o=original.apply(this,args);
  Object.defineProperty(o,'fontSize',{get:()=>12,set(){throw Error('native setter failed');}});return o;};
 const before=serialize();assert.throws(()=>ctx.insertText({text:'Rejected',style:{fontSize:28}}),e=>e.details.rolledBack===true);
 assert.equal(serialize(),before);assert.equal(doc.isModified,false);
 doc.content.CreateChild=original;assert.equal(ctx.insertText({text:'Next',style:{fontSize:28},save:true}).persisted,true);
});
test('insert_text uses the native document creation entry and preserves selection',()=>{
 doc.SelectObject(objects[0]);const selected=doc._selection[0].id;
 const r=ctx.insertText({text:'Native',style:{fontSize:28}});
 assert.equal(r.creationPath,'Document.InsertObject');assert.equal(r.writePath,'document-model');
 assert.ok(objects.at(-1).docElement);assert.equal(doc._selection[0].id,selected);
});
test('insert_text reports incomplete cleanup without claiming rollback',()=>{
 const original=doc.content.CreateChild;doc.content.CreateChild=function(...args){const o=original.apply(this,args);
  Object.defineProperty(o,'verticalAlign',{get:()=> 'top',set(){}});return o;};
 doc.RemoveObject=()=>{};const count=objects.length;
 assert.throws(()=>ctx.insertText({text:'Left over',style:{vAlign:'middle'}}),e=>
  e.details.rolledBack===false&&e.details.mutationMayHaveOccurred===true&&Boolean(e.details.rollbackError));
 assert.equal(objects.length,count+1);assert.equal(doc.isModified,true);
});
test('insert_text cannot claim rollback when native creation throws before returning the object',()=>{
 const original=doc.InsertObject;doc.InsertObject=function(...args){original.apply(this,args);throw Error('native creation interrupted');};
 const count=objects.length;
 assert.throws(()=>ctx.insertText({text:'Unknown result'}),e=>e.details.rolledBack===false&&e.details.mutationMayHaveOccurred===true);
 assert.equal(objects.length,count+1);assert.equal(doc.isModified,true);
});
test('insert_text does not roll back after save or disk verification failure',()=>{
 for(const mode of ['throw','stale']){const count=objects.length;saveMode=mode;
  assert.throws(()=>ctx.insertText({text:'Retain for inspection',style:{fontSize:28},save:true}),e=>
   e.code==='persistence_failed'&&e.details.rolledBack===false&&e.details.mutationMayHaveOccurred===true);
  assert.equal(objects.length,count+1);
 }
});
test('insert_text refuses a non-root parent',()=>{
 rejects(()=>ctx.insertText({target:{id:'text1'},text:'x',save:true}),'invalid_argument','input');
});
test('insert_text with explicit root target reloads the inserted text node',()=>{
 const r=ctx.insertText({target:{path:'root'},text:'RootTarget',style:{fontSize:24,vAlign:'middle'},save:true,externalReload:true});
 assert.equal(r.strength,'reload');
 assert.equal(r.target.id,r.inserted.id);
 assert.equal(r.target.path,null);
 assert.equal(r.verification.reload.values.id,r.inserted.id);
 assert.equal(r.verification.reload.values.vAlign,'middle');
});
test('stale resourceURL getters do not break describeObject, findObjectsByResourceUrl, or verifiedObjectValues',()=>{
 const brokenImage={id:'broken_img',name:'brokenImg',objectType:'image',x:0,y:0,width:10,height:10,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,enabled:true,locked:false,text:'',icon:'',
  get resourceURL(){throw Error('FairyEditor.ResourceRef.GetURL failed');}};
 const brokenMovieClip={id:'broken_mc',name:'brokenMc',objectType:'movieclip',playing:false,frame:0,frameCount:undefined,x:0,y:0,width:10,height:10,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,enabled:true,locked:false,text:'',icon:'',
  get resourceURL(){throw Error('FairyEditor.ResourceRef.GetURL failed');}};
 const validObj=objects.find(o=>o.resourceURL);
 objects.unshift(brokenImage,brokenMovieClip);
 const stubDescribeObject=ctx.describeObject;
 ctx.describeObject=ctx.realDescribeObject;
 let tree;
 try{tree=ctx.describeObject(doc.content,0,4);}
 finally{ctx.describeObject=stubDescribeObject;}
 const imgNode=tree.children.find(c=>c.id==='broken_img');
 const mcNode=tree.children.find(c=>c.id==='broken_mc');
 assert.equal(imgNode.resourceURL,null);
 assert.equal(mcNode.resourceURL,null);
 assert.equal(mcNode.frameCount,null);
 assert.equal(tree.children.find(c=>c.id===validObj.id).resourceURL,validObj.resourceURL);
 const matches=[];
 ctx.findObjectsByResourceUrl(doc.content,validObj.resourceURL,matches);
 assert.ok(matches.some(o=>o.id===validObj.id));
 assert.equal(ctx.verifiedObjectValues(brokenImage).resourceURL,null);
 assert.equal(ctx.verifiedObjectValues(brokenMovieClip).resourceURL,null);
});
// ---- 0.8.21：组件实例的扩展级 override（set_instance_override） ----
// 语义依据真机 6.1.4 探针（tests/reports/p9-2-override-probe-live.json）：
// 唯一入口是实例 docElement 的 SetExtensionProperty，落盘形态是实例节点里的扩展子节点。
const override=(extra={})=>ctx.setInstanceOverride({target:{id:'comp1'},properties:{title:'轻松',titleFontSize:28,titleColor:'#333333'},save:true,...extra});
test('instance override lands in the extension child node of the instance',()=>{
 const r=override();
 assert.equal(r.persisted,true);
 assert.equal(r.writePath,'document-model');
 assert.equal(r.extentionType,'Button');
 assert.equal(r.verification.xml.title,'轻松');
 assert.equal(r.verification.xml.titleFontSize,28);
 assert.equal(r.verification.xml.titleColor,'#333333');
 assert.match(files['fixture.xml'],/<Button title="轻松" titleColor="#333333" titleFontSize="28"\/>/);
});
test('instance override survives a document reload',()=>{
 override();
 const r=ctx.setInstanceOverride({target:{id:'comp1'},properties:{title:'复验'},save:true,externalReload:true});
 assert.equal(r.strength,'reload');
 assert.equal(r.verification.reload.values.title,'复验');
 assert.match(files['fixture.xml'],/title="复验"/);
});
test('instance override does not touch the source component',()=>{
 override();
 // 覆盖只落在实例节点上：夹具里 comp1 之外的节点不受影响
 assert.equal(objects.length,4);
 assert.equal(objects[3].extention.title,'轻松');
});
test('unsupported extension property is rejected before any write',()=>{
 rejects(()=>ctx.setInstanceOverride({target:{id:'comp1'},properties:{fontSize:30},save:true}),'unsupported_property','input');
 assert.doesNotMatch(files['fixture.xml'],/<Button/);
});
test('instance override rejects a non-instance target',()=>{
 rejects(()=>ctx.setInstanceOverride({target:{id:'text1'},properties:{title:'x'},save:true}),'invalid_argument','input');
 assert.doesNotMatch(files['fixture.xml'],/<Button/);
});
test('instance override rejects a source component without an extension',()=>{
 const inst=objects[3];
 delete inst.extention;
 rejects(()=>ctx.setInstanceOverride({target:{id:'comp1'},properties:{title:'x'},save:true}),'invalid_argument','input');
 assert.doesNotMatch(files['fixture.xml'],/<Button/);
});
test('instance override rejects a color that is not six-digit RGB',()=>{
 rejects(()=>ctx.setInstanceOverride({target:{id:'comp1'},properties:{titleColor:'#11223344'},save:true}),'invalid_argument','input');
 assert.doesNotMatch(files['fixture.xml'],/<Button/);
});
test('instance override rejects a non-positive font size',()=>{
 rejects(()=>ctx.setInstanceOverride({target:{id:'comp1'},properties:{titleFontSize:0},save:true}),'invalid_argument','input');
});
// ---- 0.8.21：replace_object_resource 支持组件实例（P9-3） ----
// 语义依据真机 6.1.4 探针（tests/reports/p9-3-replace-instance-live.json）：
// 走 Document.ReplaceSelection，id/name/xy/relation/显式 size 全部保留；
// 没有显式 size 时尺寸跟随新源组件（FGUI 语义，不是 Bridge 改的）。
const swapComp=(extra={})=>{
 resources['ui://fixture0panel2']={id:'panel2',owner:{id:'fixture0'},type:'component',width:100,height:50,GetURL:()=>'ui://fixture0panel2'};
 return ctx.replaceObjectResource({target:{id:'comp1'},resourceURL:'ui://fixture0panel2',save:true,...extra});
};
test('a component instance can be swapped to another component resource',()=>{
 const r=swapComp();
 assert.equal(r.persisted,true);
 assert.equal(r.writePath,'document-model');
 assert.equal(r.after.resourceURL,'ui://fixture0panel2');
 assert.match(files['fixture.xml'],/src="panel2"/);
});
test('the swap keeps the instance id, name and position',()=>{
 const before=objects[3];
 swapComp();
 const after=objects.find(o=>o.id==='comp1');
 assert.ok(after,'替换后必须还能按 id 找到同一个实例');
 assert.equal(after.name,before.name);
 assert.equal(after.x,before.x);
 assert.equal(after.y,before.y);
});
test('the swap reports the layout before and after',()=>{
 const r=swapComp();
 assert.ok(r.layout&&r.layout.before&&r.layout.after,'组件实例替换必须回报布局变化');
 assert.equal(r.layout.before.x,r.layout.after.x);
});
test('a component instance cannot be swapped to an image resource',()=>{
 rejects(()=>ctx.replaceObjectResource({target:{id:'comp1'},resourceURL:'ui://fixture0blue',save:true}),'invalid_argument','input');
 assert.equal(objects[3].resourceURL,'ui://fixture0panel');
});
test('an image object cannot be swapped to a component resource',()=>{
 swapComp();
 rejects(()=>ctx.replaceObjectResource({target:{id:'image1'},resourceURL:'ui://fixture0panel2',save:true}),'invalid_argument','input');
});
test('expected_type is asserted against the type derived from the target',()=>{
 swapComp();
 rejects(()=>ctx.replaceObjectResource({target:{id:'comp1'},resourceURL:'ui://fixture0panel2',expectedType:'image',save:true}),'invalid_argument','input');
});
test('a non-instance object is not a replaceable component instance',()=>{
 swapComp();
 rejects(()=>ctx.replaceObjectResource({target:{id:'text1'},resourceURL:'ui://fixture0panel2',save:true}),'unsupported_property','input');
});
test('instance override is undoable through the agent history',()=>{
 override();
 const r=ctx.handleCommand({action:'undo',params:{}});
 assert.equal(r.mode,'agent-instance-override');
 // 撤销恢复的是**写入前**的值（夹具里实例扩展的默认 title 是空串），不是刚写的值。
 assert.equal(r.values.title,'');
 assert.equal(objects[3].extention.title,'');
});
test('Missing XML fails closed',()=>{delete files['fixture.xml'];rejects(()=>ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24}}),'persistence_failed','xml');});
test('Malformed XML fails closed',()=>{files['fixture.xml']='<broken';rejects(()=>ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24}}),'persistence_failed','xml');});
test('XML missing target fails closed',()=>{files['fixture.xml']='<component><displayList/></component>';rejects(()=>ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24}}),'persistence_failed','xml');});
test('External reload closes, reopens and re-locates the target',()=>{const r=text({externalReload:true});assert.equal(r.persisted,true);assert.equal(r.strength,'reload');assert.equal(r.verification.externalReload,true);assert.equal(r.verification.reload.performed,true);assert.equal(closeCount,1);assert.equal(r.verification.reload.values.fontSize,40);});
test('Asserting a default-valued property must not report a false persistence failure',()=>{const r=ctx.setTextStyle({target:{id:'text1'},style:{fontSize:40,color:'#FFFFFF',align:'left',vAlign:'top',lineGap:8},save:true});assert.equal(r.persisted,true);assert.equal(r.verification.xml.color,'#FFFFFF');assert.equal(r.verification.xml.align,'left');assert.equal(r.verification.xml.vAlign,'top');});
test('A non-default value stripped from XML must still fail closed',()=>{const r=ctx.setTextStyle({target:{id:'text1'},style:{fontSize:40,lineGap:8},save:true});files['fixture.xml']=files['fixture.xml'].replace('fontSize="40"','fontSize="12"');assert.throws(()=>ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:40}}),e=>e.code==='persistence_failed'&&e.details.stage==='xml');assert.equal(r.strength,'disk');});
test('Missing XML attributes resolve to FairyGUI defaults, not null',()=>{const r=ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24,align:'center',letterSpacing:1,color:'#FFFFFF',autoSize:'none'}});assert.equal(r.persisted,true);assert.equal(r.verification.xml.color,'#FFFFFF');assert.equal(r.verification.xml.autoSize,'none');assert.equal(r.verification.xml.align,'center');});
test('Reload result is read from the reopened document, not the closed handle',()=>{const before=doc;const r=text({externalReload:true});assert.equal(before.dead,true);assert.notEqual(doc,before);assert.equal(r.documentModified,false);});
test('Without externalReload the write stays at disk strength',()=>{const r=text();assert.equal(r.strength,'disk');assert.equal(r.verification.externalReload,false);assert.equal(closeCount,0);assert.equal(r.persisted,true);});
test('Reload without save is rejected before any mutation',()=>{rejects(()=>text({save:false,externalReload:true}),'invalid_argument','input');assert.equal(closeCount,0);assert.equal(objects[2].fontSize,24);assert.equal(doc.isModified,false);});
test('Reload with verify:false is rejected before any mutation',()=>{rejects(()=>text({verify:false,externalReload:true}),'invalid_argument','input');assert.equal(closeCount,0);assert.equal(objects[2].fontSize,24);});
test('Reload falls back to the singular close overload and reports which was used',()=>{closeMode='plural-throw';const r=text({externalReload:true});assert.equal(r.verification.reload.closeStrategy,'CloseDocument');assert.deepEqual(closeUsed,['CloseDocument']);assert.equal(r.persisted,true);});
test('Reload fails when no close overload survives',()=>{closeMode='none';rejects(()=>text({externalReload:true}),'persistence_failed','reload');});
test('Reload fails when the document cannot be reopened',()=>{openMode='null';rejects(()=>text({externalReload:true}),'persistence_failed','reload');});
test('Reload catches a value the Editor drops on load even though disk XML matches',()=>{dropOnReload=true;assert.throws(()=>text({externalReload:true}),e=>e.code==='persistence_failed'&&e.details.stage==='reload'&&e.details.differences.some(d=>d.property==='fontSize'&&d.actual===24));});
test('The dropped-on-load case passes disk readback, proving reload adds coverage',()=>{dropOnReload=true;const r=text();assert.equal(r.verification.xmlReadback,true);assert.equal(r.verification.xml.fontSize,40);assert.equal(r.strength,'disk');});
test('verifyDocument can reload an already saved document without saving',()=>{const r=ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24,lineGap:4},externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.persisted,true);assert.equal(r.saved,true);assert.equal(closeCount,1);});
test('verifyDocument refuses to close a document with unsaved changes',()=>{doc.SetModified(true);rejects(()=>ctx.verifyDocument({target:{id:'text1'},expected:{fontSize:24},externalReload:true}),'invalid_argument','reload');assert.equal(closeCount,0);});
test('Snapshot mode never closes the document even if asked',()=>{const r=ctx.verifyDocument({});assert.equal(closeCount,0);assert.equal(r.strength,'none');assert.equal(r.persisted,false);});
test('Button state API cannot silently replace whole button',()=>{objects[0].objectType='button';rejects(()=>replace('image1',{state:'up'}),'unsupported_property','input');assert.equal(replaceCount,0);});
const set=(id,property,value,extra={})=>ctx.handleCommand({action:'set_property',params:{target:{id},property,value,save:true,...extra}});
const insert=(extra={})=>ctx.handleCommand({action:'insert_object',params:{url:'ui://fixture0red',x:5,y:6,name:'inserted',save:true,...extra}});
const remove=(id,extra={})=>ctx.handleCommand({action:'remove_object',params:{target:{id},save:true,...extra}});
test('set_property persists a numeric property through save and disk readback',()=>{const r=set('text1','x',42);assert.equal(r.ok,true);assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.after,42);assert.equal(r.verification.xml.x,42);assert.equal(r.history.agentUndoCount,1);});
test('set_property verifies boolean defaults in both directions',()=>{const r=set('image1','visible',false);assert.equal(r.persisted,true);assert.equal(r.verification.xml.visible,false);const r2=set('image1','visible',true);assert.equal(r2.persisted,true);assert.equal(r2.verification.xml.visible,true);});
test('set_property without save never claims persistence',()=>{const r=set('text1','x',7,{save:false});assert.equal(r.saved,false);assert.equal(r.persisted,false);assert.equal(r.strength,'none');assert.equal(files['fixture.xml'],fixture);});
test('set_property rejects non-whitelist property before mutation',()=>{rejects(()=>set('text1','evil',1),'unsupported_property','input');assert.equal(objects[2].x,0);});
test('set_property rejects invalid numeric before mutation',()=>{rejects(()=>set('text1','x','abc'),'invalid_argument','input');assert.equal(objects[2].x,0);});
test('set_property external reload round-trips the value',()=>{const r=set('text1','scaleX',1.5,{externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values.scaleX,1.5);assert.equal(closeCount,1);});
test('insert_object saves and reads the new node back from XML',()=>{const r=insert();assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.verification.xml.name,'inserted');assert.equal(r.verification.xml.resourceURL,'ui://fixture0red');assert.equal(r.verification.xml.x,5);assert.equal(objects.length,5);});
test('insert_object rejects reload without save before inserting',()=>{rejects(()=>insert({save:false,externalReload:true}),'invalid_argument','input');assert.equal(objects.length,4);});
test('remove_object verifies absence on disk after save',()=>{const r=remove('loader1');assert.equal(r.persisted,true);assert.equal(r.verification.xmlReadback,true);assert.equal(objects.length,3);assert.ok(!files['fixture.xml'].includes('loader1'));});
test('remove_object external reload proves the node stays gone',()=>{const r=remove('loader1',{externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.absent,true);assert.equal(closeCount,1);});
test('remove_object without save does not claim persistence',()=>{const r=remove('loader1',{save:false});assert.equal(r.saved,false);assert.equal(r.persisted,false);assert.equal(files['fixture.xml'],fixture);});
test('remove_object fails closed when the disk write is stale',()=>{saveMode='stale';rejects(()=>remove('loader1'),'persistence_failed','xml');});
const upsert=(extra={})=>ctx.upsertTransition({transition:{name:'fade',frameRate:30,items:[{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]},save:true,...extra});
test('upsert_transition persists through save and disk readback',()=>{const r=upsert();assert.equal(r.ok,true);assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.target.type,'transition');assert.equal(r.verification.xml.present,true);assert.equal(r.verification.xml.itemCount,1);assert.equal(r.transitions.length,1);});
test('upsert_transition without save never claims persistence',()=>{const r=upsert({save:false});assert.equal(r.saved,false);assert.equal(r.persisted,false);assert.equal(r.strength,'none');assert.ok(!files['fixture.xml'].includes('fade'));});
test('upsert_transition external reload round-trips the transition',()=>{const r=upsert({externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.performed,true);assert.equal(r.verification.reload.values.itemCount,1);assert.equal(closeCount,1);});
test('upsert_transition rejects reload without save before mutating',()=>{rejects(()=>upsert({save:false,externalReload:true}),'invalid_argument','input');assert.equal(transitions.length,0);assert.equal(closeCount,0);});
test('upsert_transition fails closed when save throws',()=>{saveMode='throw';rejects(()=>upsert(),'persistence_failed','save');assert.equal(transitions.length,1);});
test('upsert_transition fails closed on stale XML',()=>{saveMode='stale';rejects(()=>upsert(),'persistence_failed','xml');});
test('upsert_transition reload catches a transition the reload drops',()=>{dropTransitionOnReload=true;rejects(()=>upsert({externalReload:true}),'persistence_failed','reload');});
test('add_transition_item persists the new item count',()=>{upsert();const r=ctx.addTransitionItem({name:'fade',item:{type:'Alpha',targetId:'loader1',frame:5,value:{value:1}},save:true});assert.equal(r.persisted,true);assert.equal(r.verification.xml.itemCount,2);});
test('remove_transition verifies absence on disk after save',()=>{upsert();const r=ctx.removeTransition({name:'fade',save:true});assert.equal(r.persisted,true);assert.equal(r.verification.xml.present,false);assert.ok(!files['fixture.xml'].includes('name="fade"'));});
test('remove_transition external reload proves it stays gone',()=>{upsert();const r=ctx.removeTransition({name:'fade',save:true,externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values.present,false);assert.equal(closeCount,1);});
test('mutation failure still restores the transition snapshot',()=>{upsert({save:false});assert.throws(()=>ctx.addTransitionItem({name:'fade',item:{type:'Alpha',targetId:'missing-target',frame:0,value:{value:1}}}),/targetId/);assert.equal(transitions.find(t=>t.name==='fade')._items.length,1);});
// --- verify_transition (P8-3) ---------------------------------------------
// 这些用例直接往 transitions 里塞编辑器可能留下的坏数据；经 upsert_transition
// 创建的轨道都会被写入前校验挡住，测不到校验器本身。
function rawTransition(name,targetId,type,frame,value){
 const t=makeTransition(name);
 transitions.push(t);
 const item=t.CreateItem(targetId,type,frame);
 Object.assign(item.value,value||{});
 return {t,item};
}
test('verify_transition reports a valid transition as clean',()=>{
 upsert();
 const r=ctx.verifyTransition({});
 assert.equal(r.ok,true);
 assert.equal(r.readOnly,true);
 assert.equal(r.summary.valid,true);
 assert.equal(r.summary.clean,true);
 assert.equal(r.summary.transitionCount,1);
 assert.equal(r.transitions[0].name,'fade');
 assert.equal(r.transitions[0].itemCount,1);
 assert.equal(r.transitions[0].checks.targets,1);
});
test('verify_transition is read-only: no save, no dirty flag',()=>{
 upsert();
 const before=files['fixture.xml'];
 assert.equal(doc.isModified,false);
 const r=ctx.verifyTransition({name:'fade'});
 assert.equal(r.readOnly,true);
 assert.equal(doc.isModified,false);
 assert.equal(files['fixture.xml'],before);
 assert.equal(closeCount,0);
});
test('verify_transition flags a deleted target object',()=>{
 upsert({save:false});
 objects.splice(objects.findIndex(o=>o.id==='image1'),1);
 const r=ctx.verifyTransition({name:'fade'});
 assert.equal(r.summary.valid,false);
 assert.equal(r.transitions[0].errors[0].code,'target_missing');
 assert.equal(r.transitions[0].errors[0].targetId,'image1');
});
test('verify_transition flags an out-of-range Alpha keyframe',()=>{
 rawTransition('bad-alpha','image1','Alpha',0,{f1:2});
 const r=ctx.verifyTransition({name:'bad-alpha'});
 assert.equal(r.summary.errorCount,1);
 assert.equal(r.transitions[0].errors[0].code,'value_out_of_range');
 assert.equal(r.transitions[0].errors[0].phase,'start');
});
test('verify_transition flags a negative Size keyframe',()=>{
 rawTransition('bad-size','image1','Size',0,{f1:-10,f2:20});
 const r=ctx.verifyTransition({name:'bad-size'});
 assert.equal(r.transitions[0].errors[0].code,'value_out_of_range');
 assert.equal(r.transitions[0].errors[0].axis,'x');
});
test('verify_transition warns about XY keyframes outside the canvas',()=>{
 rawTransition('slide','image1','XY',0,{f1:500,f2:20,b1:true,b2:true,b3:false});
 const r=ctx.verifyTransition({name:'slide'});
 assert.equal(r.summary.valid,true);
 assert.equal(r.summary.warningCount,1);
 assert.equal(r.transitions[0].warnings[0].code,'position_outside_canvas');
 assert.equal(r.transitions[0].checks.bounds.checked,1);
});
test('verify_transition can skip the canvas bounds check',()=>{
 rawTransition('slide','image1','XY',0,{f1:500,f2:20,b1:true,b2:true,b3:false});
 const r=ctx.verifyTransition({name:'slide',checkBounds:false});
 assert.equal(r.summary.warningCount,0);
 assert.equal(r.transitions[0].checks.bounds.checked,0);
});
test('verify_transition flags a missing nested transition',()=>{
 rawTransition('nested','image1','Transition',0,{s:'missing-nested',i:1,f1:0});
 const r=ctx.verifyTransition({name:'nested'});
 assert.equal(r.summary.valid,false);
 assert.equal(r.transitions[0].errors[0].code,'nested_transition_missing');
});
test('verify_transition flags a missing Sound resource',()=>{
 rawTransition('sound','image1','Sound',0,{s:'ui://fixture0missing',i:100});
 const r=ctx.verifyTransition({name:'sound'});
 assert.equal(r.summary.valid,false);
 assert.equal(r.transitions[0].errors[0].code,'resource_missing');
});
test('verify_transition reports a tween without its endpoint instead of throwing',()=>{
 const {item}=rawTransition('broken-tween','image1','Alpha',0,{f1:0});
 item.tween=true;
 const r=ctx.verifyTransition({name:'broken-tween'});
 assert.equal(r.summary.valid,false);
 assert.equal(r.transitions[0].errors[0].code,'tween_missing_endpoint');
});
test('verify_transition rejects a transition name that does not exist',()=>{
 rejects(()=>ctx.verifyTransition({name:'no-such-transition'}),'target_not_found','editor');
});
test('verify_transition checks target/track compatibility',()=>{
 upsert();
 const original=ctx.CS.FairyEditor.FTransition.GetAllowType;
 ctx.CS.FairyEditor.FTransition.GetAllowType=(target,type)=>type!=='Alpha';
 try{
  const r=ctx.verifyTransition({name:'fade'});
  assert.equal(r.summary.valid,false);
  assert.equal(r.transitions[0].errors[0].code,'target_type_unsupported');
 }finally{ctx.CS.FairyEditor.FTransition.GetAllowType=original;}
});
test('verify_transition warns about an empty transition',()=>{
 transitions.push(makeTransition('empty'));
 const r=ctx.verifyTransition({name:'empty'});
 assert.equal(r.summary.valid,true);
 assert.equal(r.summary.warningCount,1);
 assert.equal(r.transitions[0].warnings[0].code,'empty_transition');
});
// --- add_keyframes / set_keyframe / duplicate_transition (P8-3 写侧) ------
function fadeTransition(items){ctx.upsertTransition({transition:{name:'fade',frameRate:30,items},save:true});}
const addFrames=(keyframes,extra={})=>ctx.addKeyFrames({name:'fade',keyframes,save:true,...extra});
const twoFrames=[{type:'Alpha',targetId:'image1',frame:10},{type:'Alpha',targetId:'image1',frame:30}];
test('add_keyframes creates timeline keyframes and persists the item count',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 const r=addFrames(twoFrames);
 assert.equal(r.ok,true);
 assert.equal(r.operation,'keyframes_added');
 assert.equal(r.result.length,2);
 assert.equal(r.result[0].frame,10);
 assert.equal(r.persisted,true);
 assert.equal(r.strength,'disk');
 assert.equal(r.verification.xml.itemCount,3);
 assert.equal(r.transitions[0].items.length,3);
});
test('add_keyframes samples the target object state when no value is given',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 objects.find(o=>o.id==='image1').alpha=0.4;
 const r=addFrames([{type:'Alpha',targetId:'image1',frame:10}]);
 assert.equal(r.result[0].value,0.4);
});
test('add_keyframes rejects an occupied track frame before mutating',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 assert.throws(()=>addFrames([{type:'Alpha',targetId:'image1',frame:0}]),/关键帧已存在/);
 assert.equal(transitions[0]._items.length,1);
 assert.equal(doc.isModified,false); // 预检失败不得留下半写入
});
test('add_keyframes rejects a batch that collides with itself before mutating',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 assert.throws(()=>addFrames([{type:'Alpha',targetId:'image1',frame:10},{type:'Alpha',targetId:'image1',frame:10}]),/同一批次关键帧重复/);
 assert.equal(transitions[0]._items.length,1);
});
test('add_keyframes validates every target before creating the first keyframe',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 assert.throws(()=>addFrames([{type:'Alpha',targetId:'image1',frame:10},{type:'Alpha',targetId:'ghost',frame:20}]),/targetId 不存在/);
 assert.equal(transitions[0]._items.length,1);
});
test('add_keyframes restores the playhead and timeline mode afterwards',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 const r=addFrames(twoFrames);
 assert.equal(r.ok,true);
 assert.equal(doc.timelineMode,false);
 assert.equal(doc.head,0);
 assert.equal(doc.editingTransition,null);
});
test('add_keyframes keeps an already open timeline and its playhead',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 doc.EnterTimelineMode('fade');
 doc.head=7;
 const r=addFrames(twoFrames);
 assert.equal(r.ok,true);
 assert.equal(doc.timelineMode,true);
 assert.equal(String(doc.editingTransition.name),'fade');
 assert.equal(doc.head,7);
});
test('add_keyframes external reload round-trips the new keyframes',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 const r=addFrames(twoFrames,{externalReload:true});
 assert.equal(r.strength,'reload');
 assert.equal(r.verification.reload.values.itemCount,3);
 assert.equal(closeCount,1);
});
test('add_keyframes refuses reload without save before mutating',()=>{
 rejects(()=>ctx.addKeyFrames({name:'fade',keyframes:twoFrames,externalReload:true}),'invalid_argument','input');
 assert.equal(transitions.length,0);
 assert.equal(closeCount,0);
});
const locateMid={itemIndex:1};
const setFrame=(changes,extra={})=>ctx.setKeyframe({name:'fade',...locateMid,changes,save:true,...extra});
test('set_keyframe persists frame, label, ease, repeat and yoyo',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 addFrames(twoFrames);
 const r=setFrame({frame:12,label:'mid',ease:'Cubic.InOut',repeat:2,yoyo:true});
 assert.equal(r.ok,true);
 assert.equal(r.operation,'keyframe_updated');
 assert.equal(r.result.item.frame,12);
 assert.equal(r.result.item.label,'mid');
 assert.equal(r.result.item.tween,null);
 assert.equal(r.persisted,true);
 assert.equal(r.verification.xml.itemCount,3);
 const live=transitions[0]._items.find(it=>it.frame===12);
 assert.equal(live.easeType,'Cubic');
 assert.equal(live.easeInOutType,'InOut');
 assert.equal(live.repeat,2);
 assert.equal(live.yoyo,true);
});
const tweenFade=()=>fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0},tween:{duration:30,ease:'Quad.Out',start:{value:0},end:{value:1}}}]);
const setMidByTriple=(changes,extra={})=>ctx.setKeyframe({name:'fade',targetId:'image1',type:'Alpha',frame:10,changes,save:true,...extra});
test('set_keyframe enables tween on a keyframe inserted into an existing tween',()=>{
 tweenFade();
 addFrames([{type:'Alpha',targetId:'image1',frame:10}]);
 const r=setMidByTriple({tween:true,endValue:{value:0.25}});
 assert.equal(r.ok,true);
 assert.equal(r.result.item.tween.duration,20);
 assert.equal(r.result.item.tween.end,0.25);
 assert.equal(r.result.itemIndex,1);
 assert.equal(r.result.syntheticEndpoint,false);
 assert.equal(r.verification.xml.itemCount,2);
 assert.equal(r.persisted,true);
});
test('set_keyframe external reload proves the tween survives reopen',()=>{
 tweenFade();
 addFrames([{type:'Alpha',targetId:'image1',frame:10}]);
 const r=setMidByTriple({tween:true,endValue:{value:0.25}},{externalReload:true});
 assert.equal(r.strength,'reload');
 assert.equal(r.verification.reload.values.itemCount,2);
});
test('set_keyframe locates a hidden tween endpoint by target/type/frame',()=>{
 tweenFade();
 addFrames([{type:'Alpha',targetId:'image1',frame:10}]);
 const r=setMidByTriple({label:'endpoint'});
 assert.equal(r.result.syntheticEndpoint,true);
 assert.equal(r.result.itemIndex,null);
 assert.equal(r.result.item.label,'endpoint');
 assert.equal(r.persisted,true);
});
test('set_keyframe refuses tween on a plain track keyframe before mutating',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 addFrames(twoFrames);
 assert.throws(()=>setFrame({tween:true}),/不在 Tween 关系中/);
 assert.equal(transitions[0]._items[1].tween,false);
 assert.equal(transitions[0]._items.length,3);
 assert.equal(doc.isModified,false);
});
test('keyframe writes re-enter a rebuilt transition instead of a stale editing reference',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 addFrames(twoFrames);
 doc.EnterTimelineMode('fade');
 const stale=doc.editingTransition;
 assert.throws(()=>ctx.setKeyframe({name:'fade',itemIndex:0,changes:{frame:12,ease:'Bogus'},save:true}),/不支持的缓动类型/);
 assert.notEqual(doc.editingTransition,transitions[0]);
 assert.equal(doc.editingTransition,stale);
 const r=addFrames([{type:'Alpha',targetId:'image1',frame:20}]);
 assert.equal(r.ok,true);
 assert.equal(r.verification.expected.itemCount,4);
 assert.equal(transitions[0]._items.length,4);
});
test('set_keyframe rejects a frame collision before writing',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 addFrames(twoFrames);
 assert.throws(()=>setFrame({frame:30}),/目标帧已存在/);
 assert.equal(transitions[0]._items.filter(it=>it.frame===30).length,1);
});
test('set_keyframe rejects unknown change fields before mutating',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 assert.throws(()=>setFrame({evil:1}),/未知字段/);
 assert.equal(transitions[0]._items[0].frame,0);
});
test('set_keyframe locates by targetId, type and frame',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 addFrames(twoFrames);
 const r=ctx.setKeyframe({name:'fade',targetId:'image1',type:'Alpha',frame:10,changes:{label:'ten'},save:true});
 assert.equal(r.ok,true);
 assert.equal(r.result.item.frame,10);
 assert.equal(r.result.item.label,'ten');
});
test('set_keyframe rejects locate input without itemIndex or track triple',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 assert.throws(()=>ctx.setKeyframe({name:'fade',changes:{label:'x'},save:true}),/不支持的 Transition 轨道类型/);
});
const duplicate=(extra={})=>ctx.duplicateTransition({name:'fade',newName:'fadeCopy',save:true,...extra});
test('duplicate_transition renames the copy and persists it',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 const r=duplicate();
 assert.equal(r.ok,true);
 assert.equal(r.operation,'duplicated');
 assert.equal(r.result.duplicate.name,'fadeCopy');
 assert.equal(r.result.requestedName,'fadeCopy');
 assert.equal(r.result.structureNormalized,false);
 assert.equal(r.persisted,true);
 assert.equal(r.strength,'disk');
 assert.equal(r.verification.xml.itemCount,1);
 assert.deepEqual(transitions.map(t=>t.name),['fade','fadeCopy']);
});
test('duplicate_transition refuses an existing name before copying',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 assert.throws(()=>duplicate({newName:'fade'}),/Transition 已存在/);
 assert.equal(transitions.length,1);
});
test('duplicate_transition external reload proves the copy survives reopen',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 addFrames(twoFrames);
 const r=duplicate({externalReload:true});
 assert.equal(r.strength,'reload');
 assert.equal(r.verification.reload.values.itemCount,3);
});
test('duplicate_transition without a requested name keeps the editor auto name',()=>{
 fadeTransition([{type:'Alpha',targetId:'image1',frame:0,value:{value:0}}]);
 const r=ctx.duplicateTransition({name:'fade',save:true});
 assert.equal(r.result.duplicate.name,'t1');
 assert.equal(r.result.requestedName,null);
 assert.equal(r.persisted,true);
});
const importImage=(extra={})=>ctx.importImage({packageName:'Fixture',sourcePath:'/src/new.png',save:true,...extra});
test('import_image saves package manifest and verifies item on disk',async()=>{files['/src/new.png']='PNGDATA';const r=await importImage();assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.verification.xml.present,true);assert.equal(r.verification.xml.name,'new');assert.equal(r.verification.xml.fileExists,true);});
test('import_image external reload reloads the asset from disk',async()=>{files['/src/new.png']='PNGDATA';const r=await importImage({externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.strategy,'assetReload');assert.equal(r.verification.reload.performed,true);});
test('import_image without save does not claim persistence',async()=>{files['/src/new.png']='PNGDATA';const r=await importImage({save:false});assert.equal(r.saved,false);assert.equal(r.persisted,false);assert.ok(!files['/pkg/package.xml'].includes('new.png'));});
test('import_image fails closed when the package save is stale',async()=>{files['/src/new.png']='PNGDATA';pkgSaveMode='stale';await assert.rejects(()=>importImage(),e=>e.code==='persistence_failed'&&e.details.stage==='xml');});
test('create_component rejects externalReload before mutating',()=>{assert.throws(()=>ctx.createComponent({packageName:'Fixture',componentName:'NewC',save:true,externalReload:true}),e=>e.code==='invalid_argument'&&e.details.stage==='input');assert.equal(packageItems.filter(i=>i.name==='NewC.xml').length,0);});
test('create_component saves the package manifest',()=>{const r=ctx.createComponent({packageName:'Fixture',componentName:'NewC',save:true});assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.verification.xml.type,'component');assert.equal(r.saved,true);});
test('create_branch creates the package branch root, directory and manifest',()=>{
 const r=ctx.createBranch({name:'de'});
 assert.equal(r.created,true);
 assert.equal(r.branches.join(','),'de');
 assert.equal(r.activeBranch,'');
 assert.equal(r.packageBranches.length,1);
 assert.equal(r.packageBranches[0].created,true);
 assert.equal(r.packageBranches[0].rootItem.branch,'de');
 assert.ok(branchDirectories.has('/pkg/assets_de'));
 assert.equal(typeof files['/pkg/assets_de/Fixture/package_branch.xml'],'string');
});
test('create_component under an active branch writes a branch item and verifies package_branch.xml',()=>{
 ctx.createBranch({name:'de'});
 ctx.switchBranch({name:'de'});
 const r=ctx.createComponent({packageName:'Fixture',componentName:'BranchComp',save:true});
 assert.equal(r.branch,'de');
 assert.equal(r.strength,'disk');
 assert.equal(r.verification.file,'/pkg/assets_de/Fixture/package_branch.xml');
 assert.equal(r.verification.xml.type,'component');
 const item=branchItems.find(i=>i.name==='BranchComp.xml');
 assert.ok(item,'分支组件必须是独立的分支条目');
 assert.equal(item.branch,'de');
 assert.equal(packageItems.some(i=>i.name==='BranchComp.xml'),false);
 assert.ok(files['/pkg/assets_de/Fixture/BranchComp.xml']);
 assert.ok(files['/pkg/assets_de/Fixture/package_branch.xml'].includes('BranchComp.xml'));
});
test('list_items branch view overlays trunk items with branch resources',()=>{
 ctx.createBranch({name:'de'});
 ctx.switchBranch({name:'de'});
 ctx.createComponent({packageName:'Fixture',componentName:'BridgeFixture'});
 ctx.createComponent({packageName:'Fixture',componentName:'BranchOnly'});
 const view=ctx.handleCommand({action:'list_items',params:{packageName:'Fixture',branch:'de'}});
 assert.equal(view.branch,'de');
 assert.equal(view.branchItemCount,2);
 assert.ok(view.items.some(i=>i.branch==='de'&&i.name==='BridgeFixture.xml'),'同名分支资源必须覆盖主干');
 assert.equal(view.items.filter(i=>i.branch===''&&i.name==='BridgeFixture.xml').length,0);
 assert.ok(view.items.some(i=>i.branch===''&&i.name==='BridgeFixture.xml')===false);
 assert.ok(view.items.some(i=>i.branch==='de'&&i.name==='BranchOnly.xml'));
 assert.ok(view.effectiveCount<view.trunkItemCount+view.branchItemCount,'被覆盖的主干条目不应重复出现');
});
test('read-only branch views can target a non-active branch without switching',()=>{
 ctx.createBranch({name:'de'});
 ctx.switchBranch({name:'de'});
 ctx.createComponent({packageName:'Fixture',componentName:'BranchOnly'});
 const activeView=ctx.handleCommand({action:'list_items',params:{packageName:'Fixture'}});
 assert.equal(activeView.branch,'de','省略 branch 时必须按活跃分支列出视图');
 ctx.switchBranch({name:''});
 const view=ctx.handleCommand({action:'list_items',params:{packageName:'Fixture',branch:'de'}});
 assert.equal(view.branch,'de');
 assert.ok(view.items.some(i=>i.branch==='de'&&i.name==='BranchOnly.xml'));
 const trunk=ctx.handleCommand({action:'list_items',params:{packageName:'Fixture',branch:''}});
 assert.equal(trunk.branch,null);
 assert.ok(trunk.items.some(i=>i.name==='BridgeFixture.xml'));
 assert.equal(trunk.items.some(i=>i.branch),false,'主干视图不能混入分支根或分支资源');
});
test('document writes are rejected when the open document belongs to another branch',()=>{
 ctx.createBranch({name:'de'});
 ctx.switchBranch({name:'de'});
 rejects(()=>set('text1','x',42),'branch_mismatch','branch');
 rejects(()=>ctx.handleCommand({action:'clear_atlas_markers',params:{}}),'branch_mismatch','branch');
});
test('switching back to trunk lets trunk documents be written again',()=>{
 ctx.createBranch({name:'de'});
 ctx.switchBranch({name:'de'});
 ctx.switchBranch({name:''});
 const r=set('text1','x',42);
 assert.equal(r.persisted,true);
 assert.match(r.verification.file,/fixture\.xml$/);
});
test('remove_movieclip verifies absence in package.xml after save',async()=>{const r=await ctx.removeMovieClip({url:'ui://fixture0mc1',force:true,save:true});assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.verification.xml.present,false);assert.ok(!files['/pkg/package.xml'].includes('mc1'));});
test('remove_movieclip rejects externalReload before deleting',async()=>{await assert.rejects(()=>ctx.removeMovieClip({url:'ui://fixture0mc1',force:true,save:true,externalReload:true}),e=>e.code==='invalid_argument'&&e.details.stage==='input');assert.ok(resources['ui://fixture0mc1']);});
test('remove_movieclip without save keeps absence unverified',async()=>{const r=await ctx.removeMovieClip({url:'ui://fixture0mc1',force:true,save:false});assert.equal(r.saved,false);assert.equal(r.persisted,false);assert.equal(r.strength,'none');});
// --- verify_document tree spec --------------------------------------------
const TREE_SPEC={type:'component',children:[
 {id:'image1',type:'image',resourceURL:'ui://fixture0red'},
 {name:'icon',type:'loader'},
 {name:'title',type:'text',fontSize:24},
 {name:'panel',type:'component',children:[{name:'innerLabel',fontSize:12}]}
]};
test('Tree spec compares structure and props on Editor and disk',()=>{const r=ctx.verifyDocument({expected:TREE_SPEC});assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.verification.mode,'tree');assert.equal(r.verification.checked,6);assert.equal(r.verification.xmlChecked,5);assert.equal(r.verification.xmlSkipped,1);});
test('Tree spec targets a subtree and leaves XML deeper levels unclaimed',()=>{const r=ctx.verifyDocument({target:{id:'comp1'},expected:{type:'component',children:[{name:'innerLabel',fontSize:12}]}});assert.equal(r.persisted,true);assert.equal(r.verification.checked,2);assert.equal(r.verification.xmlChecked,1);assert.equal(r.verification.xmlSkipped,1);});
test('Tree spec exact mode fails on missing child',()=>rejects(()=>ctx.verifyDocument({expected:{children:[{id:'image1'}]}}),'editor_rejected','editor'));
test('Tree spec exact mode fails on extra child',()=>{objects.push({id:'extra1',name:'extra',objectType:'image',resourceURL:'ui://fixture0red'});rejects(()=>ctx.verifyDocument({expected:TREE_SPEC}),'editor_rejected','editor');});
test('Tree spec fails on property mismatch deep in the tree',()=>{assert.throws(()=>ctx.verifyDocument({expected:{children:[{id:'image1'},{name:'icon'},{name:'title',fontSize:99},{name:'panel',children:[{name:'innerLabel'}]}]}}),e=>e.code==='editor_rejected'&&e.details.node==='expected.children[2]');});
test('Tree spec subset mode tolerates extra children',()=>{objects.push({id:'extra1',name:'extra',objectType:'image',resourceURL:'ui://fixture0red'});const r=ctx.verifyDocument({expected:{childrenMode:'subset',children:[{id:'text1',fontSize:24},{name:'panel'}]}});assert.equal(r.verification.editorReadback,true);assert.equal(r.persisted,true);assert.equal(r.strength,'disk');});
test('Tree spec subset mode reports a missing node as target_not_found',()=>rejects(()=>ctx.verifyDocument({expected:{childrenMode:'subset',children:[{name:'nope'}]}}),'target_not_found','editor'));
test('Tree spec subset child without a locator is rejected at input',()=>rejects(()=>ctx.verifyDocument({expected:{childrenMode:'subset',children:[{fontSize:24}]}}),'invalid_argument','input'));
test('Tree spec unknown property is rejected at input',()=>rejects(()=>ctx.verifyDocument({expected:{children:[{id:'image1',evil:1}]}}),'unsupported_property','input'));
test('Tree spec childrenMode without children is rejected',()=>rejects(()=>ctx.verifyDocument({expected:{childrenMode:'subset'}}),'invalid_argument','input'));
test('Tree spec flat expected still requires target',()=>rejects(()=>ctx.verifyDocument({expected:{fontSize:24}}),'invalid_argument','input'));
test('Tree spec XML count mismatch fails closed',()=>{files['fixture.xml']=files['fixture.xml'].replace(/<component id="comp1"[^/]*\/>/,'');rejects(()=>ctx.verifyDocument({expected:TREE_SPEC}),'persistence_failed','xml');});
test('Tree spec XML property mismatch names the node',()=>{files['fixture.xml']=files['fixture.xml'].replace('fontSize="24"','fontSize="99"');assert.throws(()=>ctx.verifyDocument({expected:TREE_SPEC}),e=>e.code==='persistence_failed'&&e.details.stage==='xml'&&e.details.node==='expected.children[2]');});
test('Tree spec reload walks the whole tree on the reopened document',()=>{const r=ctx.verifyDocument({expected:TREE_SPEC,externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.checked,6);assert.equal(closeCount,1);});
test('Tree spec reload catches a value the reload drops',()=>{text();dropOnReload=true;assert.throws(()=>ctx.verifyDocument({expected:{childrenMode:'subset',children:[{id:'text1',fontSize:40}]},externalReload:true}),e=>e.code==='persistence_failed'&&e.details.stage==='reload');});
test('Tree spec reload refuses a dirty document before closing',()=>{doc.SetModified(true);rejects(()=>ctx.verifyDocument({expected:TREE_SPEC,externalReload:true}),'invalid_argument','reload');assert.equal(closeCount,0);});
// --- Phase 4: list/group layout, relation, gearDisplay, controller ----------
function addListObject(){
 const o={id:'list1',name:'lst',objectType:'list',x:300,y:10,width:200,height:100,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',
  layout:'column',selectionMode:'single',lineGap:0,columnGap:0,defaultItem:'',autoResizeItem:false,align:'none',verticalAlign:'none',selectionController:'',foldInvisibleItems:false,clearOnPublish:false,scrollItemToViewOnClick:false,overflow:'visible',marginStr:'0,0,0,0',numChildren:0,GetChildAt:()=>null,GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};
 attachLayoutMembers(o);objects.push(o);return o;
}
function addGroupObject(){
 const o={id:'grp1',name:'grp',objectType:'group',x:300,y:200,width:120,height:60,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:false,grayed:false,text:'',icon:'',
  advanced:false,layout:'',lineGap:0,columnGap:0,excludeInvisibles:false,mainGridMinSize:0,mainGridIndex:0,autoSizeDisabled:false,collapsed:false,GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}};
 attachLayoutMembers(o);objects.push(o);return o;
}
const setList=(fields,extra={})=>ctx.handleCommand({action:'set_list_layout',params:{target:{id:'list1'},save:true,...fields,...extra}});
const setGroup=(fields,extra={})=>ctx.handleCommand({action:'set_group_layout',params:{target:{id:'grp1'},save:true,...fields,...extra}});
const setRel=(id,relations,extra={})=>ctx.handleCommand({action:'set_relation',params:{target:{id},relations,save:true,...extra}});
const setGear=(id,controller,pages,extra={})=>ctx.handleCommand({action:'set_gear_display',params:{target:{id},controller,pages,save:true,...extra}});
const setCtrl=(extra={})=>ctx.handleCommand({action:'set_controller',params:{name:'c1',save:true,...extra}});

test('set_list_layout persists typed fields through save and disk readback',()=>{addListObject();const r=setList({layout:'flow_vertical',lineGap:8,columnGap:4});assert.equal(r.persisted,true);assert.equal(r.strength,'disk');assert.equal(r.after.layout,'flow_vt');assert.equal(r.verification.xml.lineGap,8);assert.equal(r.verification.xml.columnGap,4);});
test('set_list_layout rejects a non-list target',()=>{rejects(()=>ctx.handleCommand({action:'set_list_layout',params:{target:{id:'text1'},lineGap:8,save:true}}),'invalid_argument','input');});
test('set_list_layout rejects an unknown field before mutating',()=>{addListObject();rejects(()=>setList({evil:1}),'unsupported_property','input');assert.equal(objects.find(o=>o.id==='list1').lineGap,0);});
test('set_list_layout without fields is rejected',()=>{addListObject();rejects(()=>ctx.handleCommand({action:'set_list_layout',params:{target:{id:'list1'},save:true}}),'invalid_argument','input');});
test('set_list_layout resolves defaultItem to a component resource',()=>{addListObject();const r=setList({defaultItem:'ui://fixture0panel'});assert.equal(r.persisted,true);assert.equal(r.verification.xml.defaultItem,'ui://fixture0panel');});
test('set_list_layout external reload round-trips layout fields',()=>{addListObject();const r=setList({layout:'flow_horizontal',lineGap:6},{externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values.layout,'flow_hz');assert.equal(closeCount,1);});
test('set_list_layout fails closed on stale XML',()=>{addListObject();saveMode='stale';rejects(()=>setList({lineGap:8}),'persistence_failed','xml');});
test('set_group_layout requires advanced for layout fields',()=>{addGroupObject();rejects(()=>setGroup({layout:'vt'}),'invalid_argument','input');});
test('set_group_layout persists advanced group fields',()=>{addGroupObject();const r=setGroup({advanced:true,layout:'vertical',lineGap:12,excludeInvisibles:true});assert.equal(r.persisted,true);assert.equal(r.verification.xml.advanced,true);assert.equal(r.verification.xml.excludeInvisibles,true);assert.equal(r.after.layout,'vt');});
test('set_relation persists parent and object-target relations',()=>{const r=setRel('text1',[{sidePair:'right-right'},{target:{id:'image1'},pairs:[{source:'width',target:'width'}]}]);assert.equal(r.persisted,true);assert.equal(r.verification.xml['relation.'],'right-right');assert.equal(r.verification.xml['relation.image1'],'width-width');});
test('set_relation round-trips through external reload',()=>{const r=setRel('text1',[{sidePair:'width-width,height-height'}],{externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values['relation.'],'height-height,width-width');});
test('set_relation rejects an invalid sidePair before mutating',()=>{rejects(()=>setRel('text1',[{sidePair:'bogus-pair'}]),'invalid_argument','input');assert.equal(objects[2].relations._items.length,0);});
test('set_relation rejects a self target',()=>{rejects(()=>setRel('text1',[{target:{id:'text1'},sidePair:'left-left'}]),'invalid_argument','input');});
test('set_gear_display binds a controller page and persists',()=>{const r=setGear('image1','c1',['1']);assert.equal(r.persisted,true);assert.equal(r.verification.xml['gearDisplay.controller'],'c1');assert.equal(r.verification.xml['gearDisplay.pages'],'1');});
test('set_gear_display accepts page names and resolves to ids',()=>{const r=setGear('image1','c1',['page1']);assert.equal(r.persisted,true);assert.equal(r.verification.xml['gearDisplay.pages'],'1');});
test('set_gear_display clears the gear when controller is empty',()=>{setGear('image1','c1',['0']);const r=setGear('image1','');assert.equal(r.persisted,true);assert.equal(r.verification.xml['gearDisplay.controller'],'');});
test('set_gear_display rejects a missing controller',()=>{rejects(()=>setGear('image1','nope',['0']),'target_not_found','input');assert.equal(objects[0]._gears.length,0);});
test('set_gear_display reload round-trips controller and pages',()=>{const r=setGear('image1','c1',['0','1'],{externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values['gearDisplay.controller'],'c1');});
test('set_controller creates a controller and persists pages',()=>{const r=ctx.handleCommand({action:'set_controller',params:{name:'c2',create:true,pages:['a','b'],save:true}});assert.equal(r.persisted,true);assert.equal(r.verification.xml.pageCount,2);assert.equal(r.verification.xml.pageNames,'a,b');});
test('set_controller replaces pages and updates selection',()=>{const r=setCtrl({pages:['x','y','z'],selectedIndex:2});assert.equal(r.persisted,true);assert.equal(r.after.pageNames,'x,y,z');assert.equal(r.verification.xml.selectedIndex,2);});
test('set_controller missing name without create fails as target_not_found',()=>{rejects(()=>ctx.handleCommand({action:'set_controller',params:{name:'ghost',pages:['a'],save:true}}),'target_not_found','input');});
test('set_controller remove verifies absence on disk',()=>{const r=setCtrl({remove:true});assert.equal(r.persisted,true);assert.equal(r.verification.xml.present,false);assert.ok(!files['fixture.xml'].includes('name="c1"'));});
test('set_controller reload proves the controller survives reopen',()=>{const r=setCtrl({selectedIndex:1,externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.verification.reload.values.selectedIndex,1);assert.equal(closeCount,1);});
test('list_controllers returns the component controller set',()=>{const r=ctx.handleCommand({action:'list_controllers',params:{}});assert.equal(r.controllers.length,1);assert.equal(r.controllers[0].name,'c1');assert.equal(r.controllers[0].pageNames,'page0,page1');});
test('Phase 4 write actions are refused without a save-safe reload combo',()=>{addListObject();rejects(()=>ctx.handleCommand({action:'set_list_layout',params:{target:{id:'list1'},lineGap:8,externalReload:true}}),'invalid_argument','input');});

// ---- P8-0: 写入路径归位到编辑器文档模型层（DocElement） ----
// 6.1.4 实测绕过文档模型会让文档状态与序列化结果不一致，save 可能静默成功却什么都没写。
// 这些用例钉住三件事：优先走文档模型、失败可回退、绕过时 fail-closed。
test('set_property prefers the document model and reports writePath',()=>{const o=objects[2];const seen=[];o.docElement={SetProperty(p,v){seen.push([p,v]);o[p]=v;}};const r=set('text1','x',42);assert.equal(r.writePath,'document-model');assert.deepEqual(seen,[['x',42]]);assert.equal(o.x,42);assert.equal(r.persisted,true);});
test('a rejected document-model write falls back to the object model',()=>{const o=objects[2];o.docElement={SetProperty(){throw Error('doc element rejected')}};const r=set('text1','x',24);assert.equal(r.writePath,'object-model');assert.equal(o.x,24);assert.equal(r.persisted,true);});
test('a write that never marks the document dirty fails closed before save',()=>{doc.SetModified=()=>{};rejects(()=>set('text1','x',11),'persistence_failed','modified');});
test('an idempotent replace is not mistaken for a document-model bypass',()=>{const r=replace('image1');const disk=files['fixture.xml'];const r2=replace('image1');assert.equal(r2.ok,true);assert.equal(r2.saved,true);assert.equal(files['fixture.xml'],disk);});
test('writes without a document element still report the object-model path',()=>{const r=set('text1','x',13);assert.equal(r.writePath,'object-model');assert.equal(r.persisted,true);});
// 真机复验发现的缺陷：writePath 早先只在 set_property 路径里赋值，其余写路径
// 继承上一个 action 的值，于是 set_text_style 会报出 document-model —— 谎报。
test('writePath is declared per action and never inherited from the previous one',()=>{
  const o=objects[2];
  // 模拟宿主默认不给 docElement，set_relation 会落到对象模型回退；这里显式补上
  // 文档模型入口，才能观察到两条路径各自的声明。
  o.docElement={
    SetProperty(p,v){o[p]=v;},
    UpdateRelations(xml){
      o.relations.Reset();
      if(!xml)return;
      for(let i=0;i<xml.elements.Count;i++){
        const e=xml.elements.get_Item(i);
        if(e.name!=='relation')continue;
        const pair=String(e.GetAttribute('sidePair')||'');
        if(!pair)continue;
        const tid=String(e.GetAttribute('target')||'');
        o.relations.AddItem(objects.find(x=>x.id===tid)||null,pair);
      }
    },
    SetRelation(){}
  };
  assert.equal(set('text1','x',41).writePath,'document-model');
  assert.equal(text().writePath,'object-model');          // 成员赋值，不得继承上一条
  assert.equal(setRel('text1',[{sidePair:'width-width,height-height'}]).writePath,'document-model');
  assert.equal(text().writePath,'object-model');          // 同样不得被上一条污染
  delete o.docElement;
  assert.equal(set('text1','x',42).writePath,'object-model');
});

// ---- P8-2: 资源引用图（只读） ----
// 编辑器原生的 DependencyQuery 能给出 propKey / arrayIndex 这种「哪个对象的哪个
// 属性槽」的精度。这些用例钉住四件事：槽位精度不丢、只读动作真的不写、截断必须
// 显式上报、单个资源描述失败不得拖垮整条查询。
const refs=(extra={})=>ctx.handleCommand({action:'query_references',params:{url:'ui://fixture0red',...extra}});
const deps=(extra={})=>ctx.handleCommand({action:'query_dependencies',params:{url:'ui://fixture0panel',...extra}});
test('query_references reports the exact property slot that holds the reference',()=>{
  const r=refs();
  assert.equal(r.readOnly,true);
  assert.equal(r.totalCount,2);
  const first=r.references[0];
  // referencedItem 是「被引用的资源」——ReferenceInfo 自身的身份字段指的就是它，
  // 早先把它当成引用方，会让 agent 读出「Red 引用了它自己」。
  assert.equal(first.referencedItem.packageId,'fixture0');
  assert.equal(first.referencedItem.packageName,'Fixture');
  assert.equal(first.referencedItem.itemId,'mc1');
  assert.equal(first.referencedItem.itemName,'loop.jta');
  assert.equal(first.slot.element,'image');
  assert.equal(first.slot.propKey,'src');
  assert.equal(first.slot.arrayIndex,0);
  assert.equal(first.slot.valueTypeCode,0);      // 真机 6.1.4：image 的 src 回报 id
  assert.equal(first.slot.valueType,'id');
  // 真正的引用方在 content（XML 元素节点）里
  assert.equal(first.owner.objectId,'n3_fix01');
  assert.equal(first.owner.objectName,'picture');
  assert.equal(first.owner.itemId,'fix01');
  assert.equal(first.owner.itemName,'BridgeFixture.xml');
  assert.equal(first.attributes.src,'red');
  assert.equal(first.attributes.fileName,'red.png');   // image 带 fileName 伴随属性
  assert.equal(first.attributes.xy,'10,20');
});
test('query_references reports a null owner item when the id suffix resolves to nothing',()=>{
  const second=refs().references[1];
  assert.equal(second.referencedItem.itemId,'ghost1');
  assert.equal(second.referencedItem.itemName,null);      // 包里没有这个 item，不许编一个名字
  assert.equal(second.slot.element,'list');
  assert.equal(second.slot.propKey,'pages');
  assert.equal(second.slot.arrayIndex,2);
  assert.equal(second.slot.valueType,'id');
  assert.equal(second.owner.objectId,'n4_ghost');
  assert.equal(second.owner.itemId,null);                 // fix01 之外的猜测一律不回报
  assert.equal(second.attributes.pages,'0,1,2');
});
test('An unreferenced resource returns an empty list, not a missing result',()=>{
  const r=ctx.handleCommand({action:'query_references',params:{url:'ui://fixture0blue'}});
  assert.equal(r.totalCount,0);
  assert.equal(r.references.length,0);
  assert.equal(r.truncated,false);
});
test('query_dependencies echoes the resolved seekLevel instead of assuming the default',()=>{
  const byDefault=deps();
  assert.equal(byDefault.seekLevel,'samePackage');
  assert.equal(byDefault.seekLevelCode,2);
  assert.equal(byDefault.totalCount,1);
  const all=deps({seekLevel:'all'});
  assert.equal(all.seekLevel,'all');
  assert.equal(all.seekLevelCode,3);
  assert.equal(all.totalCount,3);
  assert.equal(all.dependencies[0].isSource,true);
  assert.equal(deps({seekLevel:'same_package'}).seekLevelCode,2);   // 分隔符写法不敏感
  assert.equal(deps({seekLevel:3}).seekLevel,'all');                // 数值原样映射到名字
});
test('An unknown seekLevel and an out-of-range code are rejected before querying',()=>{
  rejects(()=>deps({seekLevel:'everything'}),'invalid_argument','input');
  rejects(()=>deps({seekLevel:9}),'invalid_argument','input');
  rejects(()=>deps({maxItems:0}),'invalid_argument','input');
  rejects(()=>deps({maxItems:99999}),'invalid_argument','input');
});
test('Truncation is reported explicitly, never silently dropped',()=>{
  const r=refs({maxItems:1});
  assert.equal(r.totalCount,2);
  assert.equal(r.references.length,1);
  assert.equal(r.truncated,true);
  assert.equal(refs().truncated,false);
  assert.equal(deps({seekLevel:'all',maxItems:2}).truncated,true);
});
test('A dependency item that cannot be described degrades to a minimal identity',()=>{
  const all=deps({seekLevel:'all'});
  const broken=all.dependencies[2].item;
  assert.equal(broken.id,'brk');
  assert.equal(broken.name,'broken.png');
  assert.equal(broken.url,null);              // 取不到就报 null，不报一段假文本
  assert.equal(all.dependencies[0].item.id,'red');    // 同一次查询里其他项照常返回
});
test('Reference queries never touch the document or the disk',()=>{
  const before=files['fixture.xml'];
  const r=refs({maxItems:1});
  const d=deps({seekLevel:'all'});
  assert.equal(r.readOnly,true);
  assert.equal(d.readOnly,true);
  assert.equal(doc.isModified,false);
  assert.equal(files['fixture.xml'],before);
  assert.equal(pkg.changed,undefined);
});
test('An unresolvable resource is rejected before any query runs',()=>{
  assert.throws(()=>ctx.handleCommand({action:'query_references',params:{url:'ui://nope'}}),/未找到/);
  assert.throws(()=>ctx.handleCommand({action:'query_dependencies',params:{url:'ui://nope'}}),/未找到/);
});
test('A project-wide query opens closed packages instead of silently undercounting',()=>{
  pkg.opened=false;
  const r=refs();
  assert.equal(pkg.opened,true);
  assert.equal(r.packages.opened,1);
  assert.equal(r.packages.skipped,false);
  assert.equal(r.packages.packageCount,1);
  const already=refs();                     // 已经打开的不重复计数
  assert.equal(already.packages.opened,0);
});
test('skipPackageOpen is an explicit opt-out that is reported as skipped',()=>{
  pkg.opened=false;
  const r=refs({skipPackageOpen:true});
  assert.equal(r.packages.skipped,true);
  assert.equal(r.packages.opened,0);
  assert.equal(pkg.opened,false);            // 代价可见，漏算风险由调用方自行承担
});


// ---- P8-2 写侧：全工程引用替换（0.8.11） ----
// 原生 ReplaceReferences 只收新资源，old 来自同一实例上 QueryReferences 查出的那批；
// 它立即改包 XML，不产生脏文档、不进 Agent 撤销栈，也没有 save 兜底。因此这些用例
// 钉住四件事：默认只预览、执行必须重新查询而不是复用预览列表、验证口径是引用图
// 而不是属性、fileName 半状态必须被显式报出而不是被宣称一致。
const replaceRefs=(extra={})=>ctx.handleCommand({action:'replace_references',params:{url:'ui://fixture0red',newUrl:'ui://fixture0blue',...extra}});
test('replace_references defaults to a preview that writes nothing',()=>{
  const r=replaceRefs();
  assert.equal(r.ok,true);
  assert.equal(r.preview,true);
  assert.equal(r.executed,false);
  assert.equal(r.totalCount,2);
  assert.equal(r.references.length,2);
  assert.equal(replaceCallCount,0);          // 预览一次原生写都不能碰
  assert.equal(refRegistry['ui://fixture0red'].length,2);
});
test('Executing re-queries on the executing instance instead of reusing the preview list',()=>{
  const preview=replaceRefs();
  assert.equal(preview.totalCount,2);
  const r=replaceRefs({mode:'execute'});
  assert.equal(r.executed,true);
  assert.equal(replaceCallCount,1);
  assert.equal(lastReplace.from,'ui://fixture0red');
  assert.equal(lastReplace.to,'ui://fixture0blue');
  assert.equal(r.replacedCount,2);
  // 执行时查到的数量必须来自当时的引用图，不是预览那次的结果
  assert.equal(r.totalCount,2);
});
test('Verification is scoped to the reference graph and refuses to claim attribute parity',()=>{
  const r=replaceRefs({mode:'execute'});
  assert.equal(r.verification.ok,true);
  assert.equal(r.verification.scope,'reference-graph');
  assert.equal(r.verification.remainingReferences,0);
  assert.equal(r.verification.targetReferences,2);
  // 原生替换不改 fileName：这是已知的落盘半状态，必须报出来而不是假装干净
  assert.equal(r.staleFileNameSlots,1);     // 两个槽位里只有 image 那个带 fileName
  assert.equal(r.warnings.length,1);
  assert.match(r.warnings[0],/fileName/);
});
test('Executing reports that the write is already on disk and cannot be undone',()=>{
  const r=replaceRefs({mode:'execute'});
  assert.equal(r.persisted,true);
  assert.equal(r.strength,'disk');
  assert.equal(r.undoable,false);
  assert.equal(r.writePath,'native-batch');
});
test('A resource with no references is a reported no-op, not a silent success',()=>{
  const r=ctx.handleCommand({action:'replace_references',params:{url:'ui://fixture0blue',newUrl:'ui://fixture0red',mode:'execute'}});
  assert.equal(r.replacedCount,0);
  assert.equal(r.verification.remainingReferences,0);
  assert.equal(r.staleFileNameSlots,0);
  assert.equal(r.warnings.length,0);       // 跨 realm：逐字段断言，别用 deepEqual
});
test('Replacing a resource with itself is rejected before any write',()=>{
  rejects(()=>ctx.handleCommand({action:'replace_references',params:{url:'ui://fixture0red',newUrl:'ui://fixture0red',mode:'execute'}}),'invalid_argument','input');
  assert.equal(replaceCallCount,0);
});
test('An invalid mode and a non-ui target are rejected before any write',()=>{
  rejects(()=>replaceRefs({mode:'replace'}),'invalid_argument','input');
  rejects(()=>replaceRefs({newUrl:'p93m2'}),'invalid_argument','input');
  rejects(()=>replaceRefs({newUrl:''}),'invalid_argument','input');
  assert.equal(replaceCallCount,0);
});
test('A type change between source and target is reported, never silently applied',()=>{
  const r=replaceRefs({mode:'execute',newUrl:'ui://fixture0panel'});
  assert.equal(r.typeChange.from,'image');
  assert.equal(r.typeChange.to,'component');
  assert.equal(r.from.id,'red');           // from/to 是 resolveItem 拿到的资源本身
  assert.equal(r.to.id,'panel');
});


// ---- P8-7 只读资源审计（0.8.19） ----
// 原生 FindUnusedResource / FindDuplicateResource 是 Pro 功能，非 Pro 真机会弹授权框
// 并把请求挂死；这里的实现只组合 DependencyQuery 与内容哈希，用例同样只钉只读语义：
// 不改引用图、不改磁盘、不宣称删得掉。
const findUnused=(extra={})=>ctx.handleCommand({action:'find_unused',params:{...extra}});
const findDup=(extra={})=>ctx.handleCommand({action:'find_duplicate',params:{...extra}});
const addAuditItem=(name,type,ext,content,opts={})=>{
 const it=makePackageItem(name,type,ext);
 Object.assign(it,opts);
 files[it.file]=content;
 return it;
};

test('find_unused reports zero-reference items without touching the reference graph',()=>{
  const used=addAuditItem('used','image','.png','USED',{exported:false});
  refRegistry[used.GetURL()]=[{}];
  const orphan=addAuditItem('orphan','image','.png','ORPHAN-12345',{exported:false,width:32,height:16});
  const before=JSON.stringify(Object.keys(refRegistry).sort());
  const r=findUnused({types:['image']});
  assert.equal(r.ok,true);
  assert.equal(r.readOnly,true);
  assert.equal(r.scope,'project');
  assert.equal(r.candidateCount,2);
  assert.equal(r.scannedCount,2);
  assert.equal(r.unusedCount,1);
  assert.equal(r.exportedUnusedCount,0);
  assert.equal(r.truncated,false);
  const names=r.items.map(x=>x.item.name);
  assert.ok(names.includes('orphan.png'));
  assert.ok(!names.includes('used.png'));
  const out=r.items.find(x=>x.item.id===orphan.id);
  assert.equal(out.packageId,'fixture0');
  assert.equal(out.packageName,'Fixture');
  assert.equal(out.fileBytes,Buffer.byteLength('ORPHAN-12345'));
  assert.equal(out.assetSize.width,32);
  assert.equal(out.assetSize.height,16);
  assert.equal(out.assetSize.bitDepth,8);
  assert.equal(JSON.stringify(Object.keys(refRegistry).sort()),before);
  assert.equal(refRegistry[used.GetURL()].length,1);
  assert.match(r.note,/只读/);
});

test('skipExported keeps exported resources out of the scan and says how many it skipped',()=>{
  const exported=addAuditItem('exportedArt','image','.png','EXPORTED',{exported:true});
  addAuditItem('localArt','image','.png','LOCAL',{exported:false});
  const r=findUnused({types:['image'],skipExported:true});
  assert.equal(r.candidateCount,2);
  assert.equal(r.exportedSkipped,1);
  assert.equal(r.scannedCount,1);
  assert.equal(r.unusedCount,1);
  assert.equal(r.items[0].item.name,'localArt.png');
  assert.notEqual(r.items[0].item.id,exported.id);
});

test('includeBranches enumerates branch listings instead of scanning trunk twice',()=>{
  pkg.CreateBranch('de');
  const branchArt=makeBranchItem('branchArt','image','.png','de');
  files[branchArt.file]='BRANCH';
  // 真机 6.1.4 的 pkg.items 同时列出分支资源；分支根的 GetItemListing 也会返回同一项。
  // 枚举两条路径时必须按 URL 去重，--no-branches 也必须真的把它排除。
  packageItems.push(branchArt);
  addAuditItem('trunkArt','image','.png','TRUNK');
  const all=findUnused({types:['image']});
  assert.equal(all.candidateCount,2);
  assert.deepEqual(Array.from(all.branches),['de']);
  assert.ok(all.items.some(x=>x.item.id===branchArt.id&&x.item.branch==='de'));
  const trunkOnly=findUnused({types:['image'],includeBranches:false});
  assert.equal(trunkOnly.candidateCount,1);
  assert.equal(trunkOnly.branches.length,0);
  assert.ok(!trunkOnly.items.some(x=>x.item.branch==='de'));
});

test('audit filters select packages and types, and reject unknown packages',()=>{
  addAuditItem('photo','image','.png','PHOTO');
  addAuditItem('widget','component','.xml','<component/>');
  const r=findUnused({packages:['Fixture'],types:'IMAGE'});
  assert.equal(r.scope,'selected');
  assert.deepEqual(Array.from(r.packages.names),['Fixture']);
  assert.equal(r.candidateCount,1);
  assert.equal(r.items[0].item.name,'photo.png');
  rejects(()=>findUnused({packages:['missing']}),'target_not_found','input');
});

test('find_unused truncates the item list but keeps the real totals',()=>{
  for(let i=0;i<3;i++)addAuditItem('orphan'+i,'image','.png','X'+i);
  const r=findUnused({types:['image'],maxItems:2});
  assert.equal(r.unusedCount,3);
  assert.equal(r.items.length,2);
  assert.equal(r.truncated,true);
  assert.equal(r.maxItems,2);
  rejects(()=>findUnused({maxItems:0}),'invalid_argument','input');
  rejects(()=>findUnused({maxItems:5001}),'invalid_argument','input');
});

test('find_duplicate groups identical content and reports wasted bytes',()=>{
  addAuditItem('a','image','.png','A'.repeat(120));
  addAuditItem('b','image','.png','A'.repeat(120));
  addAuditItem('c','image','.png','B'.repeat(30));
  addAuditItem('d','image','.png','B'.repeat(30));
  addAuditItem('e','image','.png','B'.repeat(30));
  addAuditItem('unique','image','.png','UNIQUE');
  const r=findDup({types:['image']});
  assert.equal(r.ok,true);
  assert.equal(r.readOnly,true);
  assert.equal(r.hashedCount,6);
  assert.equal(r.unreadableCount,0);
  assert.equal(r.duplicateGroupCount,2);
  assert.equal(r.duplicateItemCount,5);
  assert.equal(r.wastedBytes,180);
  assert.equal(r.groups[0].fileBytes,120);
  assert.equal(r.groups[0].itemCount,2);
  assert.equal(r.groups[0].wastedBytes,120);
  assert.equal(r.groups[1].itemCount,3);
  assert.equal(r.groups[1].wastedBytes,60);
  assert.equal(r.groups[0].items[0].fileBytes,120);
  assert.equal(r.truncated,false);
  assert.match(r.note,/MD5/);
});

test('find_duplicate reports unreadable files instead of silently dropping them',()=>{
  const r=findDup({types:['component']});   // 夹具里 BridgeFixture.xml 没有登记内容
  assert.equal(r.candidateCount,1);
  assert.equal(r.hashedCount,0);
  assert.equal(r.unreadableCount,1);
  assert.equal(r.errorCount,1);
  assert.equal(r.groups.length,0);
  assert.equal(r.errors[0].itemName,'BridgeFixture.xml');
});

test('Audit error counts stay true even when only samples are returned',()=>{
  for(let i=0;i<21;i++)makePackageItem('missing'+i,'component','.xml');
  const r=findDup({types:['component']});
  assert.equal(r.candidateCount,22);        // 21 个新条目 + 夹具里的 BridgeFixture.xml
  assert.equal(r.unreadableCount,22);
  assert.equal(r.errorCount,22);            // 计数是真实总数
  assert.equal(r.errors.length,20);         // 明细只保留样本
});

test('find_duplicate truncates groups and per-group items with explicit flags',()=>{
  for(let i=0;i<3;i++)addAuditItem('same'+i,'image','.png','A'.repeat(50));
  for(let i=0;i<2;i++)addAuditItem('other'+i,'image','.png','B'.repeat(40));
  let r=findDup({types:['image'],maxGroups:1});
  assert.equal(r.duplicateGroupCount,2);
  assert.equal(r.groups.length,1);
  assert.equal(r.truncated,true);
  r=findDup({types:['image'],maxItemsPerGroup:1});
  assert.equal(r.duplicateGroupCount,2);
  assert.equal(r.groups[0].itemCount,3);
  assert.equal(r.groups[0].items.length,1);
  assert.equal(r.groups[0].truncated,true);
  rejects(()=>findDup({maxGroups:0}),'invalid_argument','input');
  rejects(()=>findDup({maxItemsPerGroup:501}),'invalid_argument','input');
});

// ---------------------------------------------------------------- analyze_atlas_fit
function addImage(name,w,h,opts){
 const it=makePackageItem(name,'image','.png');
 it.width=w;it.height=h;
 Object.assign(it,opts||{});
 files[it.file]='PNG';
 return it;
}
const atlasFit=()=>ctx.handleCommand({action:'analyze_atlas_fit',params:{}});
const imgOf=(r,name)=>r.packages[0].images.find(i=>i.name===`${name}.png`);

test('Atlas fit is judged by the real packer limits, not by pixel-size guessing',()=>{
 addImage('small',64,64); addImage('hd',1920,1080); addImage('huge',4096,4096);
 const r=atlasFit();
 assert.equal(imgOf(r,'small').fit,'fits');
 assert.equal(imgOf(r,'huge').fit,'exceeds');
 // 全局 maxSize=2048：1920x1080 装得下，退役常量却会把它标 alone——这正是替换掉的那一刀
 assert.equal(imgOf(r,'hd').fit,'fits');
 assert.equal(imgOf(r,'hd').retiredRuleWouldAssignAlone,true);   // 退役规则会标
 assert.equal(imgOf(r,'hd').wouldAssignAlone,false);             // 真实约束不标
 assert.equal(imgOf(r,'hd').verdict,'leave-as-is');
 assert.equal(imgOf(r,'huge').retiredRuleWouldAssignAlone,true);
 assert.equal(imgOf(r,'huge').wouldAssignAlone,true);            // 4096 确实装不下，alone 是对的
 assert.equal(imgOf(r,'huge').verdict,'assign-alone');
 assert.equal(r.summary.wouldAssignAlone,1);
 // 分歧 = 磁盘标记与判定不一致。huge 磁盘上没标记、真实约束却要标记 → 分歧；
 // hd 磁盘没标记、判定也不要求 → 一致（退役常量说要标，是它自己的事，不构成分歧）。
 assert.equal(imgOf(r,'huge').disagrees,true);
 assert.equal(imgOf(r,'hd').disagrees,false);
 assert.equal(r.summary.disagreements,1);
});
test('An image that exceeds the page reports which constraint bound it and by how much',()=>{
 addImage('wide',3000,1000);
 const e=imgOf(atlasFit(),'wide');
 assert.equal(e.fit,'exceeds');
 assert.equal(e.binding,'maxWidth');
 assert.equal(e.requiredWidth,3000);
 assert.equal(e.limitWidth,2048);
});
test('Padding counts twice per side, which the old rule could never see',()=>{
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,
  atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Main',{padding:10})}});
 const it=addImage('edge',2040,10); it._atlasIndex=0;
 const e=imgOf(atlasFit(),'edge');
 assert.equal(e.fit,'exceeds');          // 2040+2*10=2060 > 2048
 assert.equal(e.requiredWidth,2060);
 assert.equal(e.padding,10);
 assert.equal(e.retiredRuleWouldAssignAlone,false);   // 退役常量完全看不到 padding
 assert.equal(e.wouldAssignAlone,true);              // 真实约束看得见，所以该标 alone
 assert.equal(e.disagrees,true);                     // 磁盘没标记而规则要标记
});
test('Rotation rescues a portrait page but is powerless under square packing',()=>{
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,
  atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Tall',{maxWidth:2048,maxHeight:4096,rotation:true})}});
 const it=addImage('tall',3000,1000); it._atlasIndex=0;
 assert.equal(imgOf(atlasFit(),'tall').fit,'fits');   // 转 90° 后 1000x3000 装得下
 // 同样的尺寸在方形图集里仍超限：正方形边长在旋转下不变
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,
  atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Sq',{maxWidth:2048,maxHeight:2048,square:true,rotation:true})}});
 const e=imgOf(atlasFit(),'tall');
 assert.equal(e.fit,'exceeds');
 assert.equal(e.binding,'squareSide');
});
test('Rotation cannot help a page that is already square in both sides',()=>{
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,
  atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Main',{rotation:true})}});
 const it=addImage('wide',3000,1000); it._atlasIndex=0;
 assert.equal(imgOf(atlasFit(),'wide').fit,'exceeds');
});
test('An image smaller than the atlas minimum is judged at the upscaled footprint',()=>{
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,
  atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Main',{minWidth:512})}});
 const it=addImage('tiny',64,64); it._atlasIndex=0;
 const e=imgOf(atlasFit(),'tiny');
 assert.equal(e.fit,'fits');
 assert.equal(e.requiredWidth,512);      // 打包器会把它放大到下限
});
test('Unknown limits are reported as unknown, never as a confident fits',()=>{
 globalSettings.atlasSetting.maxSize=0;
 const it=addImage('any',100,100);
 const e=imgOf(atlasFit(),'any');
 assert.equal(e.fit,'unknown');
 assert.equal(e.reason,'limits-unspecified');
 assert.equal(atlasFit().summary.unknown,1);
 // 判不出来不等于「不用标」：写路径据此拒绝下结论，不写盘。
 assert.equal(e.verdict,'unknown');
 assert.equal(e.wouldAssignAlone,false);
 assert.equal(atlasFit().summary.ruleUnknown,1);
});
test('A resource pinned to an unconfigured atlas is unknown, not silently judged',()=>{
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Main')}});
 const it=addImage('pinned',100,100); it._persistedAtlas='alone';
 files['/pkg/package.xml']=serializePackageXml();
 const e=imgOf(atlasFit(),'pinned');
 assert.equal(e.fit,'unknown');
 assert.equal(e.reason,'atlas-not-configured');
 // 但「这个 alone 标记该不该留」仍然判得出来：alone 不是 atlasList 里的图集名，
 // 忽略该标记后按 GetAtlasIndex 落到 Main。少了这一条，被标过的图在包级约束
 // 模式下永远 unknown，也就永远看不到可纠正的候选。
 assert.equal(e.effectiveFit,'fits');
 assert.equal(e.verdict,'alone-not-needed');
 assert.equal(e.aloneNotNeeded,true);
});
test('The atlas assignment is read from disk, not from the in-memory folderAtlas',()=>{
 // 真机 6.1.4：磁盘写了 atlas="alone"，重启后内存 folderAtlas 却回到空串。
 // 若按内存值解析归属，这张图会被当成「没指定图集」，判定整个走偏。
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,atlasList:{
  Count:2,get_Item:i=>i===0?makeAtlasSettings('Small',{maxWidth:512,maxHeight:512}):makeAtlasSettings('Big',{maxWidth:4096,maxHeight:4096})}});
 const it=addImage('pinned',3000,3000); it.folderAtlas=''; it._persistedAtlas='Big'; it._atlasIndex=0;
 files['/pkg/package.xml']=serializePackageXml();
 const e=imgOf(atlasFit(),'pinned');
 assert.equal(e.atlas,'Big');              // 磁盘上的 Big，而不是 GetAtlasIndex() 的 0(Small)
 assert.equal(e.fit,'fits');
 assert.equal(e.folderAtlasInMemory,'');     // 内存确实为空，输出如实回报
 assert.equal(e.folderAtlasOnDisk,'Big');
});
test('Images already marked alone on disk but actually fitting are counted',()=>{
 addImage('hd',1920,1080); addImage('huge',4096,4096);
 for(const it of packageItems.filter(i=>i.name.startsWith('AtlasFixture')||i.name.startsWith('hd')||i.name.startsWith('huge')))it._persistedAtlas='alone';
 files['/pkg/package.xml']=serializePackageXml();
 const r=atlasFit();
 assert.equal(imgOf(r,'hd').assignedAloneOnDisk,true);
 assert.equal(imgOf(r,'huge').assignedAloneOnDisk,true);
 assert.equal(r.summary.assignedAloneButFits,1);   // 只有 hd 是「标了 alone 但其实装得下」
 assert.equal(r.folderAtlasRoundTrip.memoryMatchesDisk,false);
});
test('Each image is judged against the atlas it actually belongs to',()=>{
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,atlasList:{
  Count:2,get_Item:i=>i===0?makeAtlasSettings('Small',{maxWidth:512,maxHeight:512}):makeAtlasSettings('Big',{maxWidth:4096,maxHeight:4096})}});
 const a=addImage('a',300,300); a._atlasIndex=0;
 const b=addImage('b',3000,3000); b._atlasIndex=1;
 const r=atlasFit();
 assert.equal(imgOf(r,'a').atlas,'Small');
 assert.equal(imgOf(r,'b').atlas,'Big');
 assert.equal(imgOf(r,'a').fit,'fits');
 assert.equal(imgOf(r,'b').fit,'fits');   // 放在 Big 里装得下
});
test('Images that never enter an atlas are counted as skipped, not judged',()=>{
 const it=addImage('noatlas',100,100); it.supportAtlas=false;
 const r=atlasFit();
 assert.equal(r.packages[0].summary.skippedNotAtlasable,1);
 assert.equal(r.packages[0].images.length,0);
});
test('Analyzing atlas fit is read-only: no atlas assignment and no dirty package',()=>{
 const it=addImage('hd',1920,1080);
 atlasFit();
 assert.equal(it.folderAtlas,'');         // 只读动作不得顺手标 alone
 assert.ok(!pkg.changed);
});
test('The report states that the retired constant rule is no longer applied',()=>{
 addImage('hd',1920,1080);
 const r=atlasFit();
 assert.equal(r.legacyRule.retiredIn,'0.8.14');
 assert.equal(r.legacyRule.stillAppliedOnPublish,false);
 assert.equal(r.legacyRule.alsoAppliedOnImport,false);
 assert.equal(r.legacyRule.longSideMin,1920);   // 常量留着只为解释历史标记的来历
});
test('The report says which constraint source the write path now judges by',()=>{
 // 导入与发布写的是同一条规则，报告必须能让读者确认它们不会各判各的。
 addImage('hd',1920,1080);
 assert.equal(atlasFit().folderAtlasRoundTrip.usedByWritePath,true);
 const pub=ctx.handleCommand({action:'get_publish_settings',params:{}});
 assert.equal(pub.atlasAssignmentRule.rule,'packer-constraints');
 assert.equal(pub.atlasAssignmentRule.aloneAtlas,'alone');
 assert.equal(pub.atlasAssignmentRule.folderAtlasSource,'package.xml');
});
test('A missing package is rejected',()=>{
 // 与相邻的 get_publish_settings 保持一致：对不存在的包抛普通 Error，不新造错误码
 assert.throws(()=>ctx.handleCommand({action:'analyze_atlas_fit',params:{packageName:'NoSuchPackage'}}),/未找到包/);
});


// ------------------------------------------------ atlas assignment on the write path
// 0.8.14：import_image / publish 不再用硬编码尺寸常量，改与 analyze_atlas_fit 共用
// decideAtlasAssignment。这一组钉的是**契约**：谁写盘、什么时候拒绝写、
// 以及跨重启后不重复施加。真机（6.1.4）证据见 tests/reports/p8-5-judgement-live.json。
function stubImportedDimensions(){
 // 真机上导入的图片带真实尺寸；夹具的 makePackageItem 恒为 64x64，
 // 那样所有导入用例都只跑「装得下」这一条分支，判定逻辑等于没被测到。
 const base=pkg.ImportResource;
 pkg.ImportResource=function(sourcePath,folderPath,fileName){
  const it=base.call(pkg,sourcePath,folderPath,fileName);
  const key=String(sourcePath);
  const registered=imageSizes[key];
  if(registered){it.width=Number(registered.width);it.height=Number(registered.height);return it;}
  const dims=/(\d+)x(\d+)\.png$/.exec(key);
  if(dims){it.width=Number(dims[1]);it.height=Number(dims[2]);}
  return it;
 };
}
const importSized=(w,h,extra={})=>{
 const src=`/src/img_${w}x${h}.png`;files[src]='PNGDATA';
 // 登记真实像素尺寸：源图尺寸读不出来时，图集前置判定只能报 unknown，
 // 那条分支在本组用例里就等于没被测到。
 imageSizes[src]={width:w,height:h};
 return ctx.importImage({packageName:'Fixture',sourcePath:src,save:true,...extra});
};

test('import_image assigns alone when the image really exceeds the pack limits',async()=>{
 stubImportedDimensions();
 const r=await importSized(4096,4096);
 assert.equal(r.atlasAssignment.verdict,'assign-alone');
 assert.equal(r.atlasAssignment.applied,true);
 assert.equal(r.atlasAssignment.binding,'maxWidth');
 assert.equal(r.atlasAssignment.limitWidth,2048);
 assert.equal(r.atlasAssignment.requiredWidth,4096);
 // 光断言内存字段不够：这条规则的真机副作用是 package.xml 里的 atlas 属性
 assert.ok(files['/pkg/package.xml'].includes('atlas="alone"'),'alone 必须真落进 package.xml');
});
test('import_image no longer marks 1920x1080 alone, which the retired constant rule did',async()=>{
 // 本次替换的核心回归：2048 的页装得下 1920x1080，退役常量的 1920/1080/2048
 // 三条硬阈值却会标 alone，且导入当场就落盘（真机已验，见 p8-5-atlas-fit-live.json）。
 stubImportedDimensions();
 const r=await importSized(1920,1080);
 assert.equal(r.atlasAssignment.verdict,'leave-as-is');
 assert.equal(r.atlasAssignment.applied,false);
 assert.equal(r.atlasAssignment.reason,'fits');
 assert.equal(r.atlasAssignment.retiredRuleWouldAssignAlone,true);   // 退役规则会标
 assert.ok(!files['/pkg/package.xml'].includes('atlas="alone"'),'装得下的图不该被标 alone');
});
test('Unsolvable constraints stop the rule from writing instead of guessing',async()=>{
 // fail-closed：上限都没告诉 packer 多大，就不能说「装得下」，更不能顺手写 alone。
 stubImportedDimensions();
 globalSettings.atlasSetting.maxSize=0;
 const r=await importSized(4096,4096);
 assert.equal(r.atlasAssignment.verdict,'unknown');
 assert.equal(r.atlasAssignment.applied,false);
 assert.equal(r.atlasAssignment.reason,'limits-unspecified');
 assert.ok(!files['/pkg/package.xml'].includes('atlas="alone"'));
});
test('A restart does not make the rule re-apply an alone marker that is already on disk',async()=>{
 // 真机 6.1.4：folderAtlas 写盘保留、重启后内存回到空串。幂等守卫若读内存值，
 // 重启后每次 publish 都会重复施加并重复 SetChanged（0.8.13 的真实缺陷）。
 stubImportedDimensions();
 const first=await importSized(4096,4096);
 assert.equal(first.atlasAssignment.applied,true);
 const it=packageItems[packageItems.length-1];
 assert.equal(it.folderAtlas,'');              // 真机形态：重启后内存为空
 assert.equal(it._persistedAtlas,'alone');     // 磁盘上仍然是 alone
 const r=await ctx.importImage({packageName:'Fixture',sourcePath:'/src/img_4096x4096.png',save:false,conflictPolicy:'replace'});
 assert.equal(r.atlasAssignment.verdict,'already-alone');
 assert.equal(r.atlasAssignment.applied,false);
});
test('An alone marker that the real constraints say is unnecessary is reported, not silently cleared',async()=>{
 // 包级约束模式下 alone 不在 atlasList 里，按现状解析只会得到 atlas-not-configured →
 // unknown，被标过的图永远看不到「该不该留」。忽略该标记后判得出来，但**不改**：
 // 清除标记的落盘语义还没在真机上验证过，不能拿它当顺带产物。
 pkg.publishSettings=makePackagePublishSettings({useGlobalAtlasSettings:false,
  atlasList:{Count:1,get_Item:()=>makeAtlasSettings('Main',{maxWidth:4096,maxHeight:4096})}});
 const it=addImage('marked',1920,1080); it._persistedAtlas='alone'; it.folderAtlas='';
 files['/pkg/package.xml']=serializePackageXml();
 const e=imgOf(atlasFit(),'marked');
 assert.equal(e.fit,'unknown');                 // as-is 口径：alone 不是配置的图集
 assert.equal(e.reason,'atlas-not-configured');
 assert.equal(e.verdict,'alone-not-needed');   // 有效口径：忽略标记后装得下
 assert.equal(e.aloneNotNeeded,true);
 assert.equal(e.disagrees,true);
});
test('The write path and the analysis agree on the same verdict',async()=>{
 // 两套口径必然打脸：分析说装得下、导入却标 alone。这一条钉住它们是同一个函数。
 stubImportedDimensions();
 await importSized(4096,4096);
 await importSized(1920,1080);
 const r=atlasFit();
 const huge=imgOf(r,'img_4096x4096');
 const hd=imgOf(r,'img_1920x1080');
 assert.equal(huge.assignedAloneOnDisk,true);
 assert.equal(huge.verdict,'already-alone');     // 磁盘已是 alone，且确实超限
 assert.equal(hd.assignedAloneOnDisk,false);
 assert.equal(hd.verdict,'leave-as-is');          // 磁盘无标记，真实约束也不要求
 assert.equal(hd.folderAtlasOnDisk,'');
 assert.equal(r.summary.wouldAssignAlone,1);   // Huge：该单独成图集（磁盘上已经是对的）
 assert.equal(r.summary.assignedAloneButFits,0);
 assert.equal(r.summary.disagreements,0);      // 两张图的磁盘标记都与判定一致
});


// -------------------------------------------------------------- set_publish_settings
// 包级发布设置走对象模型（FPackage.publishSettings 是只读 getter，且没有
// DocElement 入口）。这一组用例钉的是**契约**：写路径声明、fail-closed 顺序、
// 全量替换语义、以及 reload 必须是「从磁盘重建」而不是复用内存对象。
const setPub=(settings,extra)=>ctx.handleCommand({action:'set_publish_settings',
  params:Object.assign({packageName:pkg.name,settings:settings},extra||{})});

test('Package publish settings are written through the object model and say so',()=>{
 const r=setPub({genCode:true,codePath:'/gen'});
 assert.equal(r.writePath,'object-model');
 assert.equal(r.after.genCode,true);
 assert.equal(r.after.codePath,'/gen');
 assert.equal(r.before.genCode,false);       // before/after 都回报，调用方才看得出改了什么
 assert.equal(r.verification.editorReadback,true);
});
test('An unknown field is rejected before the package is touched',()=>{
 // 顺序很重要：校验必须发生在写入之前，否则「拒绝」时包已经被改了一半。
 assert.throws(()=>setPub({nope:1}),/未知的settings字段：nope/);
 assert.equal(pkg.publishSettings.genCode,false);
 assert.equal(pkg.changed,undefined);
});
test('A wrong-typed scalar is rejected before the package is touched',()=>{
 assert.throws(()=>setPub({genCode:'yes'}),/settings\.genCode 需要布尔值/);
 assert.equal(pkg.publishSettings.genCode,false);
 assert.throws(()=>setPub({path:123}),/settings\.path 需要字符串/);
});
test('sizeOption is a read-side projection and cannot be written back',()=>{
 // readPackSettings 把 pot 归一化成 sizeOption 输出；写回它不会落盘，纯静默丢失。
 assert.throws(()=>setPub({atlasList:[{name:'Main',packSettings:{sizeOption:'pot'}}]}),/sizeOption/);
 assert.equal(pkg.publishSettings.atlasList.Count,0);
});
test('The pack settings are edited in place, never replaced wholesale',()=>{
 // 真机实测：packSettings 是只读属性。整条替换的实现会在真机上抛
 // "Cannot assign to read only property"，而在旧夹具里一路绿灯。
 pkg.publishSettings.atlasList.Clear();
 pkg.publishSettings.atlasList.Add(makeAtlasSettings('Old'));
 const r=setPub({atlasList:[{name:'Main',packSettings:{maxWidth:1024,maxHeight:1024,padding:10}}]});
 assert.equal(r.after.atlasList.length,1);
 assert.equal(r.after.atlasList[0].packSettings.maxWidth,1024);
 // 包级 PackSettings 的其余字段保持编辑器新建对象的默认值，不由 Bridge 决定。
 assert.equal(r.after.atlasList[0].packSettings.square,false);
 assert.equal(r.after.atlasList[0].packSettings.multiPage,true);
});
test('An empty atlas list is refused before it can corrupt the package',()=>{
 // 真机实测（Editor 6.1.4）：atlasList 清空后保存，FPackage.SavePublishSettings 抛
 // "Index was out of range"，且该包此后每次 Save 都崩——是一次失败就把工程留在
 // 坏状态里，所以必须写入前就拒绝。
 assert.throws(()=>setPub({atlasList:[]}),/atlasList 不能是空列表/);
 assert.ok(pkg.publishSettings.atlasList.Count>=0);   // 没有发生 Clear
});
test('Fields with no disk encoding are disclosed before the caller asks for a reload',()=>{
 // 真机实测：package.xml 的 <publish> 只编码 maxAtlasSize / multiPage / extractAlpha，
 // padding 根本没有对应属性，写了也留不住。调用方必须在写之前就能看到这件事，
 // 而不是等 externalReload 把它变成一次失败才发现。
 const r=setPub({atlasList:[{name:'Main',packSettings:{maxWidth:2048,padding:20}}]},{save:true});
 const byField={};r.persistenceProfile.requested.forEach(e=>byField[e.field]=e.status);
 assert.equal(byField.maxWidth,'persisted');
 assert.equal(byField.padding,'losesValue');
 assert.equal(r.persistenceProfile.diskNode,'package.xml <publish>');
 assert.ok(r.note.indexOf('padding(Main)')>=0,'note 必须点出留不住的字段');
});
test('The atlas list is replaced wholesale, not merged into',()=>{
 pkg.publishSettings.atlasList.Clear();
 pkg.publishSettings.atlasList.Add(makeAtlasSettings('Old'));
 pkg.publishSettings.atlasList.Add(makeAtlasSettings('Older'));
 const r=setPub({atlasList:[{name:'Main',compression:true,packSettings:{maxWidth:1024,maxHeight:1024,padding:10}}]});
 assert.equal(r.after.atlasList.length,1);          // 旧的两条不残留
 assert.equal(r.after.atlasList[0].name,'Main');
 assert.equal(r.after.atlasList[0].packSettings.maxWidth,1024);
 assert.equal(r.after.atlasList[0].packSettings.padding,10);
});
test('Duplicate atlas names are rejected',()=>{
 // 重名会让资源上的 folderAtlas 指向哪一条变得不确定。
 assert.throws(()=>setPub({atlasList:[{name:'A'},{name:'A'}]}),/重复图集名/);
 assert.equal(pkg.publishSettings.atlasList.Count,0);
});
test('An empty atlas name is rejected',()=>{
 assert.throws(()=>setPub({atlasList:[{name:''}]}),/不能为空/);
});
test('A negative pack size is rejected before anything is written',()=>{
 assert.throws(()=>setPub({atlasList:[{name:'Main',packSettings:{padding:-1}}]}),/padding 需要非负有限数值/);
 assert.equal(pkg.publishSettings.atlasList.Count,0);
});
test('The excluded list is rebuilt from the request',()=>{
 const r=setPub({excludedList:['a','b']});
 assert.equal(r.after.excludedList.length,2);
 assert.equal(r.after.excludedList[0],'a');
 assert.equal(r.after.excludedList[1],'b');
});
test('External reload without a save is rejected up front',()=>{
 assert.throws(()=>setPub({genCode:true},{save:false,externalReload:true}),/需要先保存/);
});
test('Saving writes a publish node into package.xml',()=>{
 const r=setPub({useGlobalAtlasSettings:false},{save:true});
 assert.equal(r.saved,true);
 assert.ok(String(files['/pkg/package.xml']).indexOf('<publish')>=0);
 assert.equal(r.verification.xmlReadback,true);
 assert.equal(r.verification.xml.present,true);
 assert.equal(r.verification.xml.attributes.useGlobalAtlasSettings,'false');
});
test('Package-level pack settings survive a dispose and reopen',()=>{
 const r=setPub({useGlobalAtlasSettings:false,atlasList:[
  {name:'Main',packSettings:{maxWidth:1024,maxHeight:2048,padding:10,rotation:true}}]},{save:true,externalReload:true});
 assert.equal(r.verification.externalReload,true);
 assert.equal(r.strength,'reload');
 assert.equal(r.verification.reload.strategy,'package-dispose-open');
 // reload 后的内存必须是从磁盘重建的：重建出来的包对象不是原来那个。
 assert.equal(pkg.isReopened,true);
 assert.equal(pkg.publishSettings.useGlobalAtlasSettings,false);
 assert.equal(pkg.publishSettings.atlasList.Count,1);
 assert.equal(pkg.publishSettings.atlasList.get_Item(0).name,'Main');
});
test('A failed save is a persistence failure, not a silent success',()=>{
 pkgSaveMode='throw';
 assert.throws(()=>setPub({genCode:true},{save:true}),/保存包或工程失败/);
});
test('Package-level settings are not judged by the global atlas setting once opted out',()=>{
 // set_publish_settings 的核心用途：造一个 useGlobalAtlasSettings=false 的包，
 // 让包级 PackSettings 真正生效。没有它，包级约束路径只存在于模拟宿主。
 const it=addImage('hd',1920,1080);
 setPub({useGlobalAtlasSettings:false,atlasList:[
  {name:'Main',packSettings:{maxWidth:1024,maxHeight:1024,padding:10}}]},{save:true});
 files['/pkg/package.xml']=serializePackageXml();
 const e=imgOf(atlasFit(),'hd');
 assert.equal(e.constraintsSource,'package');
 assert.equal(e.fit,'exceeds');          // 包级上限 1024，比全局 2048 严
 assert.equal(e.requiredWidth,1940);     // 1920 + 2*10
 assert.equal(e.retiredRuleWouldAssignAlone,true);
 assert.equal(e.wouldAssignAlone,true);  // 包级约束同样判它装不下 → 要标 alone
 assert.equal(e.disagrees,true);         // 磁盘上还没有这个标记，正是待施加的那一张
});


// ------------------------------------------------------------ clear_atlas_markers
// 0.8.17：6.1.4 已证伪 folderAtlas="" 清除路线，唯一可行的是带外改 package.xml。
// 这一组钉住：只清装得下的 alone、预览不写盘、执行前备份、写后回读、Dispose 重开，
// 以及打开/未保存文档的拒绝边界。
const clearAtlas=(params={})=>ctx.handleCommand({action:'clear_atlas_markers',params:Object.assign({packageName:'Fixture'},params)});
function seedAtlasMarkers(){
 const hd=addImage('hd',1920,1080); hd._persistedAtlas='alone';
 const huge=addImage('huge',4096,4096); huge._persistedAtlas='alone';
 const clean=addImage('clean',64,64);
 files['/pkg/package.xml']=serializePackageXml();
 return {hd,huge,clean};
}
test('Clearing atlas markers previews only the images that actually fit',()=>{
 const {hd,huge,clean}=seedAtlasMarkers();
 const before=files['/pkg/package.xml'];
 const r=clearAtlas();
 assert.equal(r.mode,'preview');
 assert.equal(r.candidates.length,1);
 assert.equal(r.candidates[0].id,hd.id);
 assert.equal(r.candidates[0].folderAtlasOnDisk,'alone');
 assert.equal(r.held.find(h=>h.id===huge.id).reason,'already-alone');   // 4096 确实装不下
 assert.equal(r.held.find(h=>h.id===clean.id).reason,'not-marked-alone');
 assert.equal(r.summary.markedAloneOnDisk,2);
 assert.equal(r.summary.wouldClear,1);
 assert.equal(r.writePath,null);
 assert.equal(files['/pkg/package.xml'],before);   // 预览不写盘
});
test('Clearing atlas markers removes only the target attribute and keeps a backup',()=>{
 const {hd,huge}=seedAtlasMarkers();
 const before=files['/pkg/package.xml'];
 const r=clearAtlas({execute:true});
 assert.equal(r.mode,'execute');
 assert.equal(r.changed.length,1);
 assert.equal(r.writePath,'out-of-band-xml');
 assert.equal(r.undoable,false);
 assert.equal(r.strength,'disk');
 assert.equal(r.reloaded,true);
 assert.equal(r.reloadStrategy,'package-dispose-open');
 assert.equal(r.savedPackageBeforeEdit,true);
 // 备份是执行前内容（本次 Save 未改变任何资源，所以与 seed 后逐字相同）
 assert.equal(files[r.backupPath],before);
 const xml=files['/pkg/package.xml'];
 assert.ok(!new RegExp(`<image id="${hd.id}"[^>]*\\batlas=`).test(xml),'目标标记应被删除');
 assert.ok(new RegExp(`<image id="${huge.id}"[^>]*\\batlas="alone"`).test(xml),'装不下的标记必须保留');
 // 跨 realm 的数组不能用 deepEqual（Prototype 不同），逐项断言
 assert.equal(r.verification.remainingAloneInPackage.length,1);
 assert.equal(r.verification.remainingAloneInPackage[0],huge.id);
 assert.equal(r.verification.targetsCleared,1);
 assert.equal(r.verification.contentOutsideTargetsUnchanged,true);
});
test('Clearing atlas markers does not add a UTF-8 BOM the file never had',()=>{
 seedAtlasMarkers();
 const r=clearAtlas({execute:true});
 assert.equal(r.verification.bomPreserved,true);
 assert.equal(files['/pkg/package.xml'].charCodeAt(0)===0xFEFF,false);
 assert.equal(files[r.backupPath].charCodeAt(0)===0xFEFF,false);
});
test('Clearing atlas markers preserves an existing UTF-8 BOM',()=>{
 seedAtlasMarkers();
 pkg.Save=function(){files['/pkg/package.xml']='\uFEFF'+serializePackageXml();this.changed=false;};
 const r=clearAtlas({execute:true});
 assert.equal(r.verification.bomPreserved,true);
 assert.equal(files['/pkg/package.xml'].charCodeAt(0),0xFEFF);
 assert.notEqual(files['/pkg/package.xml'].charCodeAt(1),0xFEFF);   // 不是双 BOM
 assert.equal(files[r.backupPath].charCodeAt(0),0xFEFF);
});
test('Clearing atlas markers can target one image by name or id',()=>{
 const {hd}=seedAtlasMarkers();
 const r=clearAtlas({execute:true,itemNames:['hd']});
 assert.equal(r.changed.length,1);
 assert.equal(r.changed[0].id,hd.id);
 // 资源名可以带扩展名，也可以不带；两种都按同一个资源解析
 const preview=clearAtlas({itemNames:['hd.png','hd']});
 assert.equal(preview.candidates.length,0);   // 已经清掉，没有候选
 assert.equal(preview.held.length,1);         // 同一资源的两种写法不构成歧义，其他图不入报告
 assert.equal(preview.held[0].id,hd.id);
 assert.equal(preview.held[0].reason,'not-marked-alone');
});
test('An unknown explicit target is rejected instead of silently doing nothing',()=>{
 seedAtlasMarkers();
 rejects(()=>clearAtlas({execute:true,itemNames:['no-such-image']}),'target_not_found','input');
 assert.equal(files['/pkg/package.xml'].includes('atlas="alone"'),true);
});
test('A name matching several images is rejected instead of clearing all of them',()=>{
 seedAtlasMarkers();
 addImage('dup',64,64); addImage('dup',64,64);
 rejects(()=>clearAtlas({execute:true,itemNames:['dup']}),'invalid_argument','input');
 assert.equal(files['/pkg/package.xml'].includes('atlas="alone"'),true);
});
test('Clearing atlas markers refuses an open document unless explicitly allowed',()=>{
 const {hd}=seedAtlasMarkers();
 openDocs.set('ui://fixture0fix01',{docURL:'ui://fixture0fix01',isModified:false});
 const before=files['/pkg/package.xml'];
 rejects(()=>clearAtlas({execute:true}),'invalid_argument','precheck');
 assert.equal(files['/pkg/package.xml'],before);
 // 允许关闭已保存的文档后可以执行，并在响应里交代关了哪些
 const r=clearAtlas({execute:true,closeOpenDocuments:true});
 assert.equal(r.closedDocuments.length,1);
 assert.equal(r.closedDocuments[0].url,'ui://fixture0fix01');
 assert.equal(openDocs.size,0);
 assert.equal(r.changed[0].id,hd.id);
});
test('An unsaved open document is always refused, even with closeOpenDocuments',()=>{
 seedAtlasMarkers();
 openDocs.set('ui://fixture0fix01',{docURL:'ui://fixture0fix01',isModified:true});
 const before=files['/pkg/package.xml'];
 rejects(()=>clearAtlas({execute:true,closeOpenDocuments:true}),'invalid_argument','precheck');
 assert.equal(files['/pkg/package.xml'],before);
});
test('A package save failure stops the out-of-band edit before touching package.xml',()=>{
 seedAtlasMarkers();
 const before=files['/pkg/package.xml'];
 pkgSaveMode='throw';
 rejects(()=>clearAtlas({execute:true}),'persistence_failed','save');
 assert.equal(files['/pkg/package.xml'],before);
});
test('Executing with no candidates is a no-op with no backup',()=>{
 addImage('clean',64,64);
 files['/pkg/package.xml']=serializePackageXml();
 const r=clearAtlas({execute:true});
 assert.equal(r.changed.length,0);
 assert.equal(r.writePath,null);
 assert.equal(r.backupPath,undefined);
 assert.equal(r.summary.wouldClear,0);
});
test('Clearing atlas markers holds branch-scoped items instead of guessing',()=>{
 const {hd}=seedAtlasMarkers();
 hd.branch='release';
 const r=clearAtlas();
 assert.equal(r.candidates.length,0);
 assert.equal(r.held.find(h=>h.id===hd.id).reason,'branch-scope-unsupported');
});


// ---------- P9-5：几何整数量化 ----------
// 真机 6.1.4 实测（tests/reports/p9-5-geometry-probe-live.json）：
// x/y/width/height 是整数几何，落盘时**向零截断**（50.5→50、-10.5→-10、49.5→49），
// 而 scale/rotation/pivot/alpha 是真浮点、落盘保留小数。
// Bridge 必须在写入前做同一套量化，并把精度损失写进响应——
// 否则调用方只能靠事后比对 XML 才发现精度被吃掉。
test('set_property quantizes float geometry and reports the precision loss',()=>{
 const r=set('text1','x',50.5);
 assert.deepEqual(plain(r.rounded),[{property:'x',from:50.5,to:50}]);
 assert.equal(r.after,50);
 assert.equal(r.verification.xml.x,50);
});
test('set_property truncates toward zero instead of flooring or rounding',()=>{
 const r=set('text1','x',-10.5);
 assert.deepEqual(plain(r.rounded),[{property:'x',from:-10.5,to:-10}]);
 const r2=set('text1','x',49.5);
 assert.deepEqual(plain(r2.rounded),[{property:'x',from:49.5,to:49}]);
});
test('set_property leaves genuinely float properties untouched',()=>{
 const r=set('text1','scaleX',0.3333);
 assert.equal(r.rounded,undefined);
 assert.equal(r.after,0.3333);
});
test('insert_object quantizes float coordinates',()=>{
 const r=insert({x:50.5,y:115.8});
 assert.deepEqual(plain(r.rounded),[{property:'x',from:50.5,to:50},{property:'y',from:115.8,to:115}]);
 assert.equal(r.verification.xml.x,50);
});
test('insert_text quantizes float coordinates and sizes',()=>{
 const r=ctx.insertText({text:'Hello',x:50.5,y:-10.5,style:{width:172.5,height:44.25},save:true});
 assert.deepEqual(plain(r.rounded),[
  {property:'x',from:50.5,to:50},
  {property:'y',from:-10.5,to:-10},
  {property:'width',from:172.5,to:172},
  {property:'height',from:44.25,to:44}]);
});
test('set_text_style quantizes float width',()=>{
 const r=ctx.setTextStyle({target:{id:'text1'},style:{width:172.5},save:true});
 assert.deepEqual(plain(r.rounded),[{property:'width',from:172.5,to:172}]);
});
test('create_component quantizes float size',()=>{
 const r=ctx.createComponent({packageName:'Fixture',componentName:'NewC',width:172.5,height:44.25,save:true});
 assert.deepEqual(plain(r.rounded),[{property:'width',from:172.5,to:172},{property:'height',from:44.25,to:44}]);
});
test('A size that quantizes to zero is rejected instead of creating a zero-sized component',()=>{
 assert.throws(()=>ctx.createComponent({packageName:'Fixture',componentName:'Tiny',width:0.5,save:true}),
  e=>e.code==='invalid_argument'&&e.details.stage==='input');
 assert.equal(packageItems.filter(i=>i.name==='Tiny.xml').length,0);
});

// ---------- P9-6：导入前缩放与图集前置判定 ----------
test('import_image scales the source down to max_size before it lands in the package',async()=>{
 stubImportedDimensions();
 imageSizes['/src/img_2560x1440.png']={width:2560,height:1440};
 files['/src/img_2560x1440.png']='PNGDATA';
 const r=await ctx.importImage({packageName:'Fixture',sourcePath:'/src/img_2560x1440.png',maxSize:1024,save:true});
 assert.equal(r.scaled.from.width,2560);
 assert.equal(r.scaled.from.height,1440);
 assert.equal(r.scaled.to.width,1024);
 assert.equal(r.scaled.to.height,576);
 assert.equal(r.scaled.scale,0.4);
 assert.equal(r.item.width,1024);
 assert.equal(r.item.height,576);
 // 原图装不下、缩放后装得下：两件事必须分开报，不能只报缩放后的结果。
 assert.equal(r.atlasPrecheck.original.fit,'exceeds');
 assert.equal(r.atlasPrecheck.original.binding,'maxWidth');
 assert.equal(r.atlasPrecheck.effective.fit,'fits');
 // 缩放后装得下，就不该再被标 alone。
 assert.equal(r.atlasAssignment.verdict,'leave-as-is');
});
test('import_image reports the atlas pre-check even when nothing is scaled',async()=>{
 stubImportedDimensions();
 imageSizes['/src/img_4096x4096.png']={width:4096,height:4096};
 files['/src/img_4096x4096.png']='PNGDATA';
 const r=await ctx.importImage({packageName:'Fixture',sourcePath:'/src/img_4096x4096.png',save:true});
 assert.equal(r.scaled,null);
 assert.equal(r.atlasPrecheck.effective.fit,'exceeds');
 assert.equal(r.atlasPrecheck.effective.binding,'maxWidth');
 assert.equal(r.atlasAssignment.verdict,'assign-alone');
});
test('import_image rejects an invalid max_size before touching the package',async()=>{
 files['/src/new.png']='PNGDATA';
 for(const bad of [0,-5,1.5,40000]){
  await assert.rejects(()=>ctx.importImage({packageName:'Fixture',sourcePath:'/src/new.png',maxSize:bad,save:true}),
   e=>e.code==='invalid_argument'&&e.details.stage==='input');
 }
});
test('import_image keeps the scaled file out of the package and drops the temporary file',async()=>{
 stubImportedDimensions();
 imageSizes['/src/img_2560x1440.png']={width:2560,height:1440};
 files['/src/img_2560x1440.png']='PNGDATA';
 const before=Object.keys(files).length;
 const r=await ctx.importImage({packageName:'Fixture',sourcePath:'/src/img_2560x1440.png',maxSize:1024,save:true});
 assert.equal(r.persisted,true);
 // 缩放中间产物留在工程里就是垃圾：临时文件必须被清掉。
 assert.deepEqual(Object.keys(files).filter(k=>k.indexOf('fgui_scale_')===0),[]);
 assert.ok(Object.keys(files).length>=before);
});

// P8-7 primitives: actual plugin, a mock of the observed native host contracts.
const primitive=(action,params)=>ctx.documentPrimitive(action,{save:true,...params});
test('create_group persists membership/order and survives reload',()=>{
 const r=primitive('create_group',{targets:[{id:'loader1'},{id:'image1'}],name:'Pair',externalReload:true});
 assert.equal(r.strength,'reload');assert.equal(r.undoable,false);
 assert.deepEqual(plain(r.orderAfter.slice(-3)),['image1','loader1','group_new']);
 assert.equal(objects.find(o=>o.id==='image1').groupId,'group_new');
 assert.equal(objects.find(o=>o.id==='group_new').name,'Pair');
});
test('duplicate preserves serialized content and restores selection and clipboard',()=>{
 doc.SelectObject(objects[2]);const cb=ctx.CS.FairyEditor.Clipboard;const old=cb.GetValue(cb.OBJECT_KEY);
 const r=primitive('duplicate_object',{target:{id:'image1'},name:'New picture',dx:4.8,dy:-25.7});
 assert.equal(r.strength,'disk');assert.equal(cb.GetValue(cb.OBJECT_KEY),old);assert.equal(cb.GetText(),'previous clipboard');
 assert.deepEqual(doc._selection.map(o=>o.id),['text1']);
 const copy=objects.find(o=>o.id==='copy_new');assert.equal(copy.x,14);assert.equal(copy.y,-5);assert.equal(copy.resourceURL,objects[0].resourceURL);
 assert.equal(r.rounded.length,2);assert.equal(copy.name,'New picture');
});
test('duplicate component override and text style survive reload',()=>{
 for(const id of ['comp1','text1']){
  setup();if(id==='comp1')objects.find(o=>o.id===id).docElement.SetExtensionProperty('title','Variant');
  const r=primitive('duplicate_object',{target:{id},externalReload:true});assert.equal(r.strength,'reload');
  assert.ok(r.verification.xml.copyPayload);assert.equal(r.verification.xml.copyPayload,r.after.copyPayload);
 }
});
test('depth uses absolute index and leaves other nodes ordered after reload',()=>{
 const r=primitive('adjust_depth',{target:{id:'text1'},index:0,externalReload:true});
 assert.equal(r.strength,'reload');assert.deepEqual(plain(r.orderAfter),['text1','image1','loader1','comp1']);
});
test('depth no-op succeeds without manufacturing a dirty document',()=>{
 files['fixture.xml']=serialize();doc.isModified=false;
 const r=primitive('adjust_depth',{target:{id:'image1'},index:0});assert.equal(r.strength,'disk');
});
test('invalid primitives reject before altering selection or document',()=>{
 const before=serialize();doc.SelectObject(objects[2]);
 const cases=[['create_group',{targets:[]}],['create_group',{targets:[{id:'image1'},{name:'picture',id:'image1'}]}],
 ['create_group',{targets:[{id:'image1'},{id:'image1'}]}],['duplicate_object',{target:{path:'root'}}],
 ['duplicate_object',{target:{id:'image1'},dx:'3'}],['duplicate_object',{target:{id:'image1'},name:''}],
 ['adjust_depth',{target:{id:'image1'},index:99}],['adjust_depth',{target:{id:'image1'},index:0.5}],
 ['duplicate_object',{target:{id:'image1'},save:false,externalReload:true}]];
 for(const [action,params] of cases)rejects(()=>primitive(action,params),'invalid_argument','input');
 assert.equal(serialize(),before);assert.deepEqual(doc._selection.map(o=>o.id),['text1']);
});
test('group members and locked objects reject without mutation',()=>{
 objects[0].groupId='g';objects[1].locked=true;
 for(const id of ['image1','loader1'])rejects(()=>primitive('duplicate_object',{target:{id}}),'invalid_argument','input');
});
test('depth refuses a destination inside a group block',()=>{
 objects[1].groupId='g';rejects(()=>primitive('adjust_depth',{target:{id:'text1'},index:1}),'invalid_argument','input');
});
test('timeline and opened group mode refuse primitives',()=>{
 doc.timelineMode=true;rejects(()=>primitive('adjust_depth',{target:{id:'text1'},index:0}),'invalid_argument','input');
 doc.timelineMode=false;doc.openedGroup=objects[0];rejects(()=>primitive('duplicate_object',{target:{id:'text1'}}),'invalid_argument','input');
});
test('native no-op and damaged clone cannot report success',()=>{
 doc.CreateGroup=()=>{};rejects(()=>primitive('create_group',{targets:[{id:'image1'},{id:'loader1'}]}),'editor_rejected','editor');
 const paste=doc.Paste.bind(doc);doc.Paste=()=>{paste();objects.at(-1).alpha=0.1;};
 rejects(()=>primitive('duplicate_object',{target:{id:'image1'}}),'editor_rejected','editor');
 assert.equal(doc.isModified,true);assert.equal(ctx.CS.FairyEditor.Clipboard.GetText(),'previous clipboard');
});
test('ignored duplicate coordinates cannot pass acceptance',()=>{
 const write=ctx.writeObjectProperty;ctx.writeObjectProperty=(o,k,v)=>{if(k!=='x')return write(o,k,v);};
 rejects(()=>primitive('duplicate_object',{target:{id:'image1'},dx:15}),'editor_rejected','editor');
});
test('stale disk and failed save cannot claim persisted structure',()=>{
 saveMode='stale';rejects(()=>primitive('adjust_depth',{target:{id:'text1'},index:0}),'persistence_failed','xml');
 saveMode='dirty';rejects(()=>primitive('duplicate_object',{target:{id:'image1'}}),'persistence_failed','save');
});
test('unsaved primitives report none and invalidated Agent history',()=>{
 const r=primitive('adjust_depth',{target:{id:'text1'},index:0,save:false});
 assert.equal(r.strength,'none');assert.equal(r.persisted,false);assert.equal(r.saved,false);
});
test('primitives are blocked during publish and cross-branch writes',async()=>{
 vm.runInContext('publishInProgress=true',ctx);
 for(const action of ['create_group','duplicate_object','adjust_depth'])
  assert.throws(()=>ctx.handleCommand({action,params:{}}),/发布进行中/);
 vm.runInContext('publishInProgress=false',ctx);
 ctx.CS.FairyEditor.App.project.activeBranch='other';
 for(const action of ['create_group','duplicate_object','adjust_depth'])
  assert.throws(()=>ctx.handleCommand({action,params:{}}));
});

const createPrimitive=(kind,params={})=>ctx.handleCommand({action:'insert_'+kind,params:{save:true,...params}});
test('Loader creation pins defaults and proves disk/reload geometry and resource',()=>{
 const r=createPrimitive('loader',{url:'ui://fixture0blue',name:'newLoader',x:12.8,y:-4.6,width:180.9,height:90.5,fill:'scale',align:'center',vAlign:'middle',shrinkOnly:true,externalReload:true});
 assert.equal(r.strength,'reload');assert.equal(r.undoable,false);assert.equal(r.creationPath,'Document.InsertObject');
 assert.equal(r.verification.xml.fill,'scale');assert.equal(r.verification.reload.values.url,'ui://fixture0blue');
 assert.equal(r.rounded.length,4);assert.equal(r.after.x,12);assert.equal(r.after.y,-4);
});
test('an empty Loader persists omitted defaults without skipping enum checks',()=>{
 const r=createPrimitive('loader',{externalReload:true});
 assert.equal(r.strength,'reload');assert.equal(r.verification.xml.url,'');assert.equal(r.verification.xml.fill,'none');
 assert.equal(r.verification.xml.align,'left');assert.equal(r.verification.xml.autoSize,false);assert.equal(r.verification.xmlSkippedKeys,undefined);
});
test('List creation persists item overrides and effective default URLs through reload',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'One',name:'first'},{url:'ui://fixture0panel',title:'Two',icon:'ui://fixture0blue',selectedTitle:'Selected',selectedIcon:'ui://fixture0red'}],layout:'flow_horizontal',columnGap:8,autoItemSize:true,externalReload:true});
 assert.equal(r.strength,'reload');assert.equal(r.after.itemCount,2);assert.equal(r.verification.xml.itemCount,2);
 assert.equal(r.verification.xml.autoItemSize,true);assert.equal(r.verification.reload.values.layout,'flow_hz');
 assert.equal(JSON.parse(r.after.items)[1].selectedTitle,'Selected');assert.equal(JSON.parse(r.after.items)[0].url,'ui://fixture0panel');
 assert.equal(objects.find(o=>o.id===r.inserted.id).numChildren,2);
});
test('an empty List needs no default item and keeps its pinned defaults',()=>{
 const r=createPrimitive('list',{externalReload:true});assert.equal(r.strength,'reload');assert.equal(r.after.itemCount,0);
 assert.equal(r.verification.xml.layout,'column');assert.equal(r.verification.xml.autoItemSize,true);assert.equal(r.verification.xml.overflow,'scroll');
});
test('List autoItemSize XML default depends on layout',()=>{
 for(const layout of ['single_column','single_row','flow_horizontal','flow_vertical','pagination'])for(const autoItemSize of [true,false]){
  const r=createPrimitive('list',{layout,autoItemSize,externalReload:true});assert.equal(r.verification.xml.autoItemSize,autoItemSize);assert.equal(r.strength,'reload');
 }
});
test('explicit per-item component URLs work without a default',()=>{
 const r=createPrimitive('list',{items:[{url:'ui://fixture0panel'}],externalReload:true});assert.equal(r.after.itemCount,1);assert.equal(JSON.parse(r.after.items)[0].url,'ui://fixture0panel');
});
test('invalid creation inputs leave memory, dirty state, selection and disk unchanged',()=>{
 const cases=[['loader',{width:0}],['list',{height:0.5}],['loader',{x:'2'}],['loader',{width:Infinity}],['loader',{fill:'stretch'}],['loader',{shrinkOnly:'false'}],['loader',{url:'https://example.invalid/image.png'}],['loader',{url:'ui://fixture0panel'}],['loader',{autoSize:true}],['list',{defaultItem:'ui://fixture0blue'}],['list',{defaultItem:'ui://fixture0component'}],['list',{items:[{}]}],['list',{items:{}}],['list',{items:Array(1001).fill({})}],['list',{items:[null]}],['list',{items:[{url:'ui://fixture0panel',bogus:1}]}],['list',{items:[{url:'ui://fixture0panel',title:3}]}],['list',{items:[{url:'ui://fixture0blue'}]}],['list',{items:[{url:'ui://fixture0panel',icon:'ui://fixture0panel'}]}],['list',{layout:'free'}],['list',{lineGap:0.5}],['list',{autoItemSize:0}],['list',{overflow:'auto'}],['list',{name:''}],['loader',{externalReload:true,save:false}],['list',{externalReload:true,verify:false}],['list',{target:{id:'comp1'}}]];
 doc._selection=[objects[0]];
 for(const [kind,params] of cases){const before=serialize();const modified=doc.isModified;assert.throws(()=>createPrimitive(kind,params));assert.equal(serialize(),before);assert.equal(doc.isModified,modified);assert.equal(doc._selection[0].id,'image1');assert.equal(files['fixture.xml'],fixture);}
});
test('native setter rejection rolls back the newly inserted node',()=>{
 const original=doc.InsertObject;doc.InsertObject=function(...args){const o=original.apply(this,args);Object.defineProperty(o,'fill',{get:()=> 'none',set(){}});return o;};
 const before=serialize();rejects(()=>createPrimitive('loader',{fill:'scale'}),'editor_rejected','editor');assert.equal(serialize(),before);assert.equal(doc.isModified,false);
});
test('creation preserves user selection and unsaved requests never claim persistence',()=>{
 doc._selection=[objects[0]];const r=createPrimitive('list',{save:false});assert.equal(r.persisted,false);assert.equal(r.strength,'none');assert.equal(files['fixture.xml'],fixture);assert.equal(doc._selection[0].id,'image1');
});
test('creation fails closed when save is stale, throws, or drops a List item',()=>{
 saveMode='stale';rejects(()=>createPrimitive('loader'),'persistence_failed','xml');
 saveMode='throw';rejects(()=>createPrimitive('list'),'persistence_failed','save');
 saveMode='normal';const save=doc.Save;doc.Save=function(){save.call(this);files['fixture.xml']=files['fixture.xml'].replace(/<item[^>]*\/>/g,'');};
 rejects(()=>createPrimitive('list',{items:[{url:'ui://fixture0panel',title:'Keep'}]}),'persistence_failed','xml');
});
test('creation respects publish, document branch, timeline and group edit guards',()=>{
 for(const kind of ['loader','list']){
  vm.runInContext('publishInProgress=true',ctx);assert.throws(()=>createPrimitive(kind),/发布进行中/);vm.runInContext('publishInProgress=false',ctx);
  doc.timelineMode=true;rejects(()=>createPrimitive(kind),'invalid_argument','input');doc.timelineMode=false;
  doc.openedGroup=objects[0];rejects(()=>createPrimitive(kind),'invalid_argument','input');doc.openedGroup=null;
  doc.packageItem.branch='other';assert.throws(()=>createPrimitive(kind));doc.packageItem.branch='';
 }
 assert.equal(objects.length,4);
});

const listRead=id=>ctx.handleCommand({action:'get_list_items',params:{target:{id}}});
const listWrite=(id,params)=>ctx.handleCommand({action:'set_list_items',params:{target:{id},...params}});
test('List item reads are side effect free and normalize default inheritance',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'One'},{title:'Two',icon:'ui://fixture0blue'}]});
 const disk=files['fixture.xml'],tree=serialize();doc._selection=[objects[0]];
 const result=listRead(r.inserted.id);assert.equal(result.readOnly,true);assert.equal(result.defaultItem,'ui://fixture0panel');
 assert.equal(result.items[0].url,'');assert.equal(result.effectiveUrls[0],'ui://fixture0panel');assert.equal(result.items[1].icon,'ui://fixture0blue');
 assert.equal(serialize(),tree);assert.equal(files['fixture.xml'],disk);assert.equal(doc.isModified,false);assert.equal(doc._selection[0].id,'image1');
});
test('List inherited items use resolved native URLs and nullable empty overrides',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel'}),id=r.inserted.id;
 listWrite(id,{items:[{title:'Inherited'}],save:true});
 const o=objects.find(o=>o.id===id),data=o.items.get_Item(0);
 assert.equal(data.url,'ui://fixture0panel');assert.equal(data.icon,null);assert.equal(data.selectedIcon,null);
 assert.equal(o.GetChildAt(0).resourceURL,'ui://fixture0panel');assert.equal(listRead(id).items[0].url,'');
 assert.equal(files['fixture.xml'].includes('<item title="Inherited"'),true);
});
test('List replacement reorders adds deletes and clears overrides through save and reload',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'One'},{title:'Two',icon:'ui://fixture0blue'}],layout:'flow_horizontal',lineGap:8,columnGap:4});
 const id=r.inserted.id;
 const updated=listWrite(id,{items:[{title:'Two updated',selectedTitle:'Selected',selectedIcon:'ui://fixture0red',name:'two'},{title:'Third'}],save:true,externalReload:true});
 assert.equal(updated.strength,'reload');assert.equal(updated.undoable,false);assert.equal(updated.after.items[0].title,'Two updated');
 assert.equal(updated.after.items[0].icon,'');assert.equal(updated.verification.xml.layout,'flow_hz');assert.equal(updated.verification.xml.lineGap,8);
 assert.equal(listRead(id).items[1].title,'Third');assert.equal(objects.find(o=>o.id===id).numChildren,2);
 const cleared=listWrite(id,{items:[],defaultItem:'',save:true,externalReload:true});assert.equal(cleared.after.itemCount,0);assert.equal(listRead(id).defaultItem,'');
 assert.equal(objects.find(o=>o.id===id).numChildren,0);
});
test('List replacement preserves mixed explicit and inherited URLs when switching defaults',()=>{
 resources['ui://fixture0other']={...resources['ui://fixture0panel'],id:'other',GetURL:()=>'ui://fixture0other'};
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel'}),id=r.inserted.id;
 listWrite(id,{items:[{title:'Inherited'},{url:'ui://fixture0other',title:'Explicit'}],save:true,externalReload:true});
 const read=listRead(id);assert.equal(read.items[0].url,'');assert.equal(read.items[1].url,'ui://fixture0other');
 listWrite(id,{defaultItem:'ui://fixture0other',items:read.items,save:true,externalReload:true});
 const next=listRead(id);assert.deepEqual(Array.from(next.effectiveUrls),['ui://fixture0other','ui://fixture0other']);
 assert.equal(next.items[0].url,'');assert.equal(next.items[1].url,'');
});
test('List replacement rejects the entire batch before any mutation',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'Keep'}]}),id=r.inserted.id;
 const disk=files['fixture.xml'],tree=serialize();doc._selection=[objects[0]];
 const cases=[{}, {items:null},{items:{}},{items:Array(1001).fill({})},{items:[null]}, {items:[{title:'valid'},{title:5}]},
  {items:[{unknown:'x'}]},{items:[{url:'ui://fixture0blue'}]}, {items:[{icon:'ui://fixture0panel'}]},
  {items:[{selectedIcon:'https://example.invalid/i.png'}]}, {items:[{url:'ui://fixture0component'}]},
  {items:[{}],defaultItem:''},{items:[],defaultItem:null},{items:[],defaultItem:'ui://fixture0blue'},
  {items:[],defaultItem:'ui://fixture0component'},{items:[],unexpected:1}, {items:[],externalReload:true},
  {items:[],save:true,verify:false,externalReload:true}];
 for(const params of cases){assert.throws(()=>listWrite(id,params));assert.equal(serialize(),tree);assert.equal(files['fixture.xml'],disk);assert.equal(doc.isModified,false);assert.equal(doc._selection[0].id,'image1');}
});
test('List read roundtrip is a no-op and unsaved replacement can be discarded',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'Keep'}]}),id=r.inserted.id;
 const before=listRead(id),disk=files['fixture.xml'];
 const noop=listWrite(id,{items:before.items});assert.equal(noop.documentModified,false);assert.equal(noop.persisted,false);
 const changed=listWrite(id,{items:[{title:'Unsaved'}]});assert.equal(changed.saved,false);assert.equal(changed.strength,'none');assert.equal(files['fixture.xml'],disk);
 doc.DiscardChanges=()=>{reloadFromDisk();doc.isModified=false;};
 ctx.handleCommand({action:'discard_document',params:{}});assert.equal(listRead(id).items[0].title,'Keep');
});
test('List replacement with verification disabled still reads back native acceptance',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel'}),id=r.inserted.id;
 const out=listWrite(id,{items:[{title:'Saved'}],save:true,verify:false});assert.equal(out.saved,true);assert.equal(out.persisted,false);assert.equal(out.strength,'none');
 assert.equal(listRead(id).items[0].title,'Saved');
});
test('List native apply rejection restores the original collection and dirty flag',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'Keep'}]}),id=r.inserted.id;
 const o=objects.find(o=>o.id===id),descriptor=Object.getOwnPropertyDescriptor(o,'items');let once=true;
 Object.defineProperty(o,'items',{...descriptor,set(next){if(once){once=false;throw Error('native setter failure');}descriptor.set(next);}});
 const tree=serialize();
 assert.throws(()=>listWrite(id,{items:[{title:'Wrong'}]}),e=>e.code==='editor_rejected'&&e.details.rolledBack===true);
 assert.equal(serialize(),tree);assert.equal(doc.isModified,false);assert.equal(listRead(id).items[0].title,'Keep');
});
test('List replacement catches stale disk dropped fields and reload losses',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'Keep'}]}),id=r.inserted.id;
 saveMode='stale';rejects(()=>listWrite(id,{items:[{title:'Stale'}],save:true}),'persistence_failed','xml');
 saveMode='normal';const save=doc.Save;doc.Save=function(){save.call(this);files['fixture.xml']=files['fixture.xml'].replace('title="Dropped"','title="Wrong"');};
 rejects(()=>listWrite(id,{items:[{title:'Dropped'}],save:true}),'persistence_failed','xml');
 doc.Save=save;
 const view=ctx.CS.FairyEditor.App.docView,open=view.OpenDocument;view.OpenDocument=function(...args){const out=open.apply(this,args);const o=objects.find(o=>o.id===id);o.items.get_Item(0).title='Lost';return out;};
 rejects(()=>listWrite(id,{items:[{title:'Reload'}],save:true,externalReload:true}),'persistence_failed','reload');
});
test('List targets and publish branch timeline lock guards fail before updates',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel'}),id=r.inserted.id;
 for(const target of [null,{}, {id,name:'x'}, {id:'image1'}, {id:'text1'}, {path:'root'}])
  for(const action of ['get_list_items','set_list_items'])assert.throws(()=>ctx.handleCommand({action,params:{target,...(action==='set_list_items'?{items:[]}: {})}}));
 doc.timelineMode=true;rejects(()=>listWrite(id,{items:[]}),'invalid_argument','input');doc.timelineMode=false;
 doc.openedGroup=objects[0];rejects(()=>listWrite(id,{items:[]}),'invalid_argument','input');doc.openedGroup=null;
 const o=objects.find(o=>o.id===id);o.locked=true;rejects(()=>listWrite(id,{items:[]}),'invalid_argument','input');assert.equal(listRead(id).itemCount,0);o.locked=false;
 vm.runInContext('publishInProgress=true',ctx);assert.throws(()=>listWrite(id,{items:[]}),/发布进行中/);vm.runInContext('publishInProgress=false',ctx);
 doc.packageItem.branch='other';assert.throws(()=>listWrite(id,{items:[]}));doc.packageItem.branch='';
});
test('List replacement refuses unsupported existing custom item data',()=>{
 const r=createPrimitive('list',{defaultItem:'ui://fixture0panel',items:[{title:'Keep'}]}),id=r.inserted.id;
 const original=doc.Serialize;doc.Serialize=function(){return new XML(serialize().replace('<item ','<item custom="preserve" '));};
 assert.equal(listRead(id).unsupportedItemData.length,1);
 rejects(()=>listWrite(id,{items:[]}),'unsupported_property','input');doc.Serialize=original;
});

// ---- 0.8.28：Issue #5 修复（singleLine、组件 mask/reversedMask、expectedType 提示、墙钟轮询保底） ----
test('singleLine persists on set_text_style and insert_text and drops when false',()=>{
 const r=ctx.setTextStyle({target:{id:'text1'},style:{singleLine:true},save:true,externalReload:true});
 assert.equal(r.persisted,true);
 assert.equal(r.strength,'reload');
 assert.equal(r.verification.xml.singleLine,true);
 assert.equal(r.verification.reload.values.singleLine,true);
 assert.match(files['fixture.xml'],/singleLine="true"/);
 assert.equal(ctx.getTextStyle({target:{id:'text1'}}).style.singleLine,true);
 const cleared=ctx.setTextStyle({target:{id:'text1'},style:{singleLine:false},save:true,externalReload:true});
 assert.equal(cleared.verification.xml.singleLine,false);
 assert.equal(cleared.verification.reload.values.singleLine,false);
 assert.doesNotMatch(files['fixture.xml'],/singleLine="true"/);
 rejects(()=>ctx.setTextStyle({target:{id:'text1'},style:{singleLine:'true'},save:true}),'invalid_argument','input');
 const ins=ctx.insertText({text:'Btn',x:10,y:20,style:{singleLine:true,autoSize:'shrink',fontSize:24},save:true,externalReload:true});
 assert.equal(ins.persisted,true);
 assert.equal(ins.strength,'reload');
 assert.equal(ins.verification.xml.singleLine,true);
 assert.equal(ins.verification.reload.values.singleLine,true);
});

test('component mask and reversedMask persist through reload, clear cleanly, and support undo/redo',()=>{
 const setMask=ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'mask',value:'image1',save:true,externalReload:true}});
 assert.equal(setMask.persisted,true);
 assert.equal(setMask.strength,'reload');
 assert.equal(setMask.verification.xml.mask,'image1');
 assert.equal(setMask.verification.reload.values.mask,'image1');
 assert.match(files['fixture.xml'],/<component size="400,300" mask="image1">/);

 const setRev=ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'reversedMask',value:true,save:true,externalReload:true}});
 assert.equal(setRev.persisted,true);
 assert.equal(setRev.strength,'reload');
 assert.equal(setRev.verification.xml.reversedMask,true);
 assert.equal(setRev.verification.reload.values.reversedMask,true);
 assert.match(files['fixture.xml'],/mask="image1" reversedMask="true"/);

 const tree=ctx.realDescribeObject(doc.content,0,1);
 assert.equal(tree.mask,'image1');
 assert.equal(tree.reversedMask,true);

 const cleared=ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'mask',value:'',save:true,externalReload:true}});
 assert.equal(cleared.persisted,true);
 assert.equal(cleared.verification.xml.mask,'');
 assert.equal(cleared.verification.xml.reversedMask,false);
 assert.equal(doc.content.mask,null);
 assert.equal(doc.content.reversedMask,false);

 const undone=ctx.handleCommand({action:'undo',params:{}});
 assert.equal(undone.property,'mask');
 assert.equal(undone.after,'image1');
 assert.equal(doc.content.mask.id,'image1');
});

test('mask and reversedMask enforce root-only, valid non-group child, and mask-before-reversedMask guards',()=>{
 rejects(()=>ctx.handleCommand({action:'set_property',params:{target:{id:'image1'},property:'mask',value:'text1'}}),'invalid_argument','input');
 rejects(()=>ctx.handleCommand({action:'set_property',params:{target:{id:'image1'},property:'reversedMask',value:true}}),'invalid_argument','input');
 rejects(()=>ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'mask',value:'missing_id'}}),'target_not_found','input');
 rejects(()=>ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'mask',value:123}}),'invalid_argument','input');
 rejects(()=>ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'reversedMask',value:true}}),'invalid_argument','input');
 objects.push({id:'group1',name:'g',objectType:'group',groupId:'',x:0,y:0,width:10,height:10,scaleX:1,scaleY:1,rotation:0,alpha:1,visible:true,touchable:true,grayed:false,text:'',icon:'',GetProperty(p){return this[p];},SetProperty(p,v){this[p]=v;}});
 rejects(()=>ctx.handleCommand({action:'set_property',params:{target:{path:'root'},property:'mask',value:'group1'}}),'invalid_argument','input');
});

test('replaceObjectResource explains expectedType is target package resource type, not host type',()=>{
 assert.throws(
  ()=>ctx.replaceObjectResource({target:{id:'loader1'},resourceURL:'ui://fixture0blue',expectedType:'loader'}),
  e=>e.code==='invalid_argument'&&e.details.stage==='input'&&e.details.receivedExpectedType==='loader'&&e.details.targetObjectType==='loader'&&/目标包资源类型/.test(e.message)
 );
});

test('focus loss restores background updates and a locked heartbeat retries next tick',()=>{
 const application=ctx.CS.UnityEngine.Application;
 application.runInBackground=false;
 ctx.onFocusChanged(false);
 assert.equal(application.runInBackground,true);
 vm.runInContext('initialized=true;editorPid=42;',ctx);
 let attempts=0,writtenPid;
 ctx.writeJsonAtomic=(_,status)=>{
  if(++attempts===1)throw Error('sharing violation');
  writtenPid=status.editorPid;
 };
 ctx.writeStatus();
 ctx.writeStatus();
 assert.equal(attempts,2);
 assert.equal(writtenPid,42);
});

test('onUpdate polls requests on wall-clock interval even when frame count has not hit modulo',()=>{
 let polled=0;
 const origPoll=ctx.pollRequests;
 const origWrite=ctx.writeStatus;
 const vmDate=vm.runInContext('Date',ctx);
 const origNow=vmDate.now;
 let fakeNow=10000;
 vmDate.now=()=>fakeNow;
 ctx.pollRequests=()=>{polled++;};
 ctx.writeStatus=()=>{};
 vm.runInContext('initialized=true;frameCount=0;lastPollMs=10000;lastStatusWrittenMs=10000;',ctx);
 try{
  // Frame 1 at +50ms: neither modulo 6 nor >=250ms -> no poll
  fakeNow=10050;ctx.onUpdate();assert.equal(polled,0);
  // Frame 2 at +300ms: frameCount=2 (not % 6) but >=250ms wall clock -> polls
  fakeNow=10300;ctx.onUpdate();assert.equal(polled,1);
  // Frame 3 at +400ms: +100ms since last poll and frameCount=3 -> no poll
  fakeNow=10400;ctx.onUpdate();assert.equal(polled,1);
  // Frame 6 at +450ms: frameCount=6 (% 6 === 0) -> polls
  fakeNow=10410;ctx.onUpdate();
  fakeNow=10420;ctx.onUpdate();
  fakeNow=10450;ctx.onUpdate();assert.equal(polled,2);
 }finally{
  ctx.pollRequests=origPoll;
  ctx.writeStatus=origWrite;
  vmDate.now=origNow;
 }
});

// verification *logic* against a mocked host, never Editor acceptance.
(async()=>{
for(const {name,run} of tests){try{setup();await run();results.push({name,passed:true});}catch(e){results.push({name,passed:false,error:e.stack,details:e.details||null});}}
const report={schemaVersion:1,suite:'p0-persistence-host',evidence:'mocked-editor-host',liveEditorVerified:false,mockedExternalReloadCovered:true,externalReloadVerified:false,passed:results.filter(r=>r.passed).length,total:results.length,cases:results};
const output=JSON.stringify(report,null,2)+'\n';
if(process.argv[2]==='--report'&&process.argv[3])fs.writeFileSync(process.argv[3],output);
process.stdout.write(output);if(results.some(r=>!r.passed))process.exitCode=1;
})();
