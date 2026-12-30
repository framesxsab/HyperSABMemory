export const styles = String.raw`
*{box-sizing:border-box}
:root{color-scheme:light;--bg:#fafaf9;--paper:#fff;--rail:#f3f4f2;--ink:#1c211f;--muted:#59635f;--line:#dfe3df;--accent:#086a55;--tint:#e6f2ed;--track:#e8ebe8;--danger:#ab342d;--shadow:0 1px 2px #101c1310;--side:232px}
:root[data-tone=dark]{color-scheme:dark;--bg:#171918;--paper:#202321;--rail:#131514;--ink:#f2f4f2;--muted:#adb6b1;--line:#353b37;--accent:#80d8b8;--tint:#203d32;--track:#3d4541;--danger:#ffa29b;--shadow:none}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 "Segoe UI",system-ui,sans-serif;overflow-wrap:anywhere}
button,select,input{font:inherit;color:inherit;border:1px solid var(--line);background:var(--paper);border-radius:6px;padding:7px 11px;max-width:100%}
button,select,summary,a{cursor:pointer}
button,a{display:inline-flex;align-items:center;justify-content:center;gap:8px;font-weight:500;transition:background .13s,color .13s}
button:hover,a:hover,summary:hover{background:var(--track)}
button:disabled{cursor:wait;opacity:.65}
a{color:inherit;text-decoration:none}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
svg{width:18px;height:18px;flex:none;vertical-align:middle}
h1,h2,h3,p,ul,ol{margin:0}html{scroll-padding-top:75px}summary>div{min-width:0;flex:1}.head a{white-space:nowrap}#title:focus-visible{outline:none}
h1{font-size:27px;letter-spacing:-.9px;line-height:1.25;font-weight:650}
h2{font-size:16px;letter-spacing:-.3px;font-weight:620}
h3{font-size:14px;font-weight:600}
small,.muted,time,.rec-meta,.trace-meta{font-size:13px;color:var(--muted)}
code,pre,kbd{font:13px/1.65 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
pre,.command{padding:14px;background:var(--rail);border-radius:6px;margin:12px 0}
[hidden]{display:none!important}
aside{position:fixed;inset:0 auto 0 0;background:var(--rail);width:var(--side);display:flex;flex-direction:column;padding:0 14px 16px;border-right:1px solid var(--line);overflow:auto;z-index:4}
.brand{display:flex;align-items:center;gap:9px;min-height:61px;font-size:16px;font-weight:680;letter-spacing:-.6px;padding:0 7px}
.brand svg{height:28px;width:28px;color:var(--accent)}
nav{margin-top:17px;display:grid;gap:4px}
aside a{justify-content:flex-start;padding:10px 13px;gap:13px;border-radius:6px;color:var(--muted);transition:none}
aside a[aria-current]{background:var(--tint);color:var(--accent);font-weight:630}
aside .foot{margin-top:auto;padding-top:36px}
.privacy{border-top:1px solid var(--line);padding:17px 12px 0;margin-top:14px;color:var(--muted);display:flex;align-items:center;gap:10px;font-size:12px}
.frame{margin-left:var(--side)}
header,.row,.between,.actions,.meta,.command,.trace-meta,.filters{display:flex;align-items:center;gap:10px}
header{position:sticky;top:0;z-index:2;height:61px;border-bottom:1px solid var(--line);padding:0 3.5%;background:var(--paper)}
header strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:590}
header .actions{margin-left:auto;flex:none}
.plain{border:0;padding:8px;background:transparent;color:var(--muted)}
main{max-width:1296px;padding:34px 4.5% 52px;margin:auto}
.title{margin-bottom:26px}
.title p{margin-top:6px;color:var(--muted)}
.between,.command{justify-content:space-between}
.grid{display:grid;grid-template-columns:minmax(0,1.72fr) minmax(290px,1fr);align-items:start;gap:22px}
.stack{display:grid;gap:20px;min-width:0}
.panel{background:var(--paper);border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow);min-width:0}
.pad,.head{padding:21px 23px}
.head{padding-bottom:15px}
.head a,.link{color:var(--accent);font-size:13px;gap:4px}
.head a svg,.link svg{width:15px}
.hero{font-size:24px;letter-spacing:-.7px;line-height:1.34;margin:16px 0 12px;max-width:31em}
.meta,.filters,.trace-meta{flex-wrap:wrap;color:var(--muted);font-size:13px}
.meta span{display:inline-flex;gap:6px;align-items:center}
.meta svg{width:15px;height:15px}
.label,.tag,.prov-observed,.prov-pass,.prov-reported,.prov-fail,.prov-unknown{font-weight:600;font-size:12px}
.label,.tag,.prov-observed,.prov-pass{color:var(--accent)}
.prov-reported,.prov-unknown{color:var(--muted)}
.prov-fail{color:var(--danger)}
.label{letter-spacing:1.15px;font-size:11px;text-transform:uppercase}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor}
.next{padding:15px 17px;margin:22px 0 18px;border-left:3px solid var(--accent);background:var(--tint);border-radius:0 6px 6px 0}
.next h3{color:var(--accent);display:flex;gap:8px;align-items:center;margin-bottom:5px;font-size:13px}
.primary{background:var(--accent);color:var(--paper);border-color:var(--accent);padding:9px 14px;border-radius:6px;font-size:13px;font-weight:600}
.primary:hover{background:var(--accent);filter:brightness(1.08)}
.actions,.filters{flex-wrap:wrap}
.entry,summary,.trace-task{padding:15px 23px;border-top:1px solid var(--line)}
.entry,.trace-task{display:flex;gap:13px;align-items:flex-start}
.entry>div,.row>div,.filters>input,.command code{min-width:0;flex:1}
.entry p,.details p{margin:4px 0}
.entry svg{color:var(--muted);margin-top:2px}
.entry time{font-size:12px;white-space:nowrap}
.entry .tag{text-transform:capitalize}
.alert{color:var(--danger)}
.entry .alert svg{color:inherit}
.usage{display:flex;align-items:baseline;gap:6px;margin-top:18px}
.usage b{font-size:23px;letter-spacing:-.6px}
.usage strong{margin-left:auto;color:var(--accent)}
.meter{display:flex;gap:3px;margin:10px 0}
.meter i{height:15px;flex:1;background:var(--track);border-radius:2px}
.meter i.used{background:var(--accent)}
details>summary{list-style:none;display:flex;align-items:center;gap:13px;cursor:pointer}
summary::-webkit-details-marker{display:none}
summary:after{content:'›';font-size:20px;color:var(--muted);margin-left:auto}
details[open]>summary:after{transform:rotate(90deg)}
.details{padding:4px 23px 20px}
.details ul,.trace-list{padding-left:18px}
.details h3,.rec-box h4{margin:16px 0 4px}
.empty{padding:24px;color:var(--muted)}
.filters{margin-bottom:18px}
.filters input{min-width:160px}
.filters select,.filters input{font-size:14px;min-height:40px}
input[type=checkbox]{accent-color:var(--accent);width:17px;height:17px}
.trace-task{flex-direction:column}
.trace-task>*{max-width:100%}
.trace-item,.trace-receipt{padding:7px 0}
.trace-task span{margin-right:6px}
.gap-badge{display:inline-block;margin:2px 6px 2px 0;padding:2px 7px;border:1px solid var(--line);border-radius:4px;background:var(--rail);color:var(--muted);font:12px/1.4 ui-monospace,Consolas,monospace}
.rec-warn{color:var(--danger);font-size:13px}
.trace-task h3,.rec-grid,.rec-cmd,.rec-meta{margin-top:14px}
.rec-grid{display:grid;grid-template-columns:1fr 1fr;gap:15px}
.rec-box ul{padding-left:20px}
.rec-cmd{font:13px/1.6 Consolas,monospace;background:var(--rail);padding:12px}
dialog{background:var(--paper);color:var(--ink);border:1px solid var(--line);border-radius:10px;max-width:min(420px,92vw);padding:24px}
dialog::backdrop,#scrim{background:#080e0b80}
dialog p{margin:14px 0 22px}
.danger{color:var(--danger)}
#notice{position:fixed;bottom:18px;right:18px;max-width:85%;background:var(--ink);color:var(--paper);padding:11px 18px;border-radius:7px;z-index:6}
#notice:empty{display:none}
#scrim{position:fixed;inset:0;border:0;z-index:3;width:100%;height:100%}
.skip{position:fixed;top:-100px;z-index:8;background:var(--paper);padding:12px}
.skip:focus{top:8px}
@media(min-width:901px){.small{--side:74px}.small aside span{display:none}.small aside a,.small .brand,.small .privacy{justify-content:center}.small aside a{padding:12px 0}}
@media(max-width:1100px){main{padding:26px 3%}.grid{gap:14px;grid-template-columns:minmax(0,1.45fr) minmax(255px,1fr)}.pad,.entry,summary,.head{padding-left:16px;padding-right:16px}.hero{font-size:21px}}
@media(max-width:900px){.frame{margin:0}aside{display:none}.open aside{display:flex}main{padding:22px 18px}.grid{grid-template-columns:1fr}.stack{gap:16px}header{padding:0 12px}.title{margin-bottom:18px}.grid>.stack{display:contents}.grid{gap:16px}.overview .focus{order:-3}.overview .attention{order:-2}.overview .budget{order:-1}}
@media(max-width:600px){.desktop{display:none}header{gap:5px;height:55px}.filters{align-items:stretch}.filters input{flex-basis:100%}.rec-grid{grid-template-columns:1fr}.entry time{white-space:normal;max-width:78px;text-align:right}.entry,summary{gap:9px}.command{flex-wrap:wrap}.command code{flex-basis:100%}h1{font-size:23px}.between{flex-wrap:wrap}.hero{font-size:20px}.meta{gap:8px}.title p{font-size:13px}.actions{gap:6px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
#title:focus{outline:0}
#branch:not(:empty):before{content:'/ ';color:var(--muted)}
#folder{color:var(--muted)}
#toggle{margin-right:6px}
#toggle:after{content:'';height:18px;border-right:1px solid var(--line);margin-left:10px}
#body .focus .label:before{content:'';display:inline-block;background:var(--accent);width:7px;height:7px;margin-right:8px;border-radius:50%}
.attention .entry>svg{color:var(--danger)}
.focus .actions a.plain:hover{color:var(--ink)}
#body .entry p{margin-bottom:0}
.budget .between svg{color:var(--accent)}
#body .focus .hero{margin-top:14px}
.trace-task .trace-list{margin:0}
#error{padding:12px;border:1px solid currentColor;margin-bottom:14px}
@media(max-width:600px){header .actions{flex-wrap:nowrap}#toggle{margin:0}#toggle:after{display:none}label.row{gap:3px}}

#inspect{display:grid;grid-template-columns:1fr 1.4fr 1fr 1fr auto;align-items:end;gap:12px;margin:18px 0}
#inspect label{min-width:0;font-size:13px;font-weight:550}
#inspect input,#inspect select{display:block;width:100%;min-width:0;margin-top:6px;padding:8px;background:var(--paper);color:var(--ink);border:1px solid var(--line);border-radius:6px;height:38px}
#inspect button{background:var(--accent);color:var(--paper);height:38px;padding:0 18px}
#inspection{font-size:13px;color:var(--muted);overflow:auto}#inspection details{border-top:1px solid var(--line)}#inspection summary{padding:10px 0;cursor:pointer;color:var(--ink)}#inspection pre{max-height:220px;overflow:auto}#inspection table{width:100%;text-align:left;font-variant-numeric:tabular-nums}
@media(max-width:900px){#inspect{grid-template-columns:1fr 1fr}#inspect button{grid-column:1/-1}}
.ev-list{list-style:none;padding:0;margin:8px 0 6px}
.ev-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid var(--line);flex-wrap:wrap}
.ev-row:last-child{border-bottom:0}
.ev-row code{min-width:0;overflow-wrap:anywhere}
.ev-state{font-size:12px;font-weight:600;white-space:nowrap}
.ev-current{color:var(--accent)}
.ev-alert{color:var(--danger)}
.ev-muted{color:var(--muted)}
.ev-note{font-size:13px;color:var(--muted);margin:6px 0}
`;
