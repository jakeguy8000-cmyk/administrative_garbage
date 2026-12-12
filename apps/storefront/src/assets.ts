/** Site CSS: mobile first, system fonts, no external requests (fast LCP, nothing to pay for). */
export const CSS = `
:root{--fg:#1a1a1a;--muted:#5c5c5c;--bg:#fff;--line:#e6e6e6;--accent:#0b5fff;--ok:#0a7a3d;--warn:#9a5b00;--radius:10px}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg)}
a{color:var(--accent)}img{max-width:100%;height:auto;display:block}
.wrap{max-width:1040px;margin:0 auto;padding:0 16px}
header.site{border-bottom:1px solid var(--line)}header.site .wrap{display:flex;align-items:center;justify-content:space-between;height:56px}
header.site a.brand{font-weight:700;text-decoration:none;color:var(--fg)}header.site nav a{margin-left:16px;text-decoration:none;color:var(--fg)}
main{padding:24px 0 48px}h1{font-size:1.6rem;line-height:1.25;margin:.2em 0 .4em}h2{font-size:1.2rem;margin-top:2em}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:20px}
.card{border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;text-decoration:none;color:inherit}
.card .body{padding:12px}.card .price{font-weight:600}
.pdp{display:grid;gap:28px}@media(min-width:820px){.pdp{grid-template-columns:1.1fr 1fr}}
.gallery img{border-radius:var(--radius);border:1px solid var(--line);aspect-ratio:1;object-fit:cover;width:100%}
.thumbs{display:flex;gap:8px;margin-top:8px;overflow-x:auto}.thumbs img{width:64px;height:64px}
.price{font-size:1.3rem;font-weight:700}.compare{color:var(--muted);text-decoration:line-through;margin-left:8px;font-weight:400}
.delivery{background:#f5f8ff;border-radius:var(--radius);padding:12px;margin:16px 0;font-size:.95rem}
.tiers{display:grid;gap:8px;margin:12px 0}.tier{display:flex;justify-content:space-between;border:1px solid var(--line);border-radius:var(--radius);padding:10px 12px;cursor:pointer}
.tier{margin:0;font-weight:600;align-items:center}.tier>span{display:flex;align-items:center}.tier input{width:auto;margin:0 10px 0 0}.tier.sel{border-color:var(--accent);background:#f5f8ff}
label{display:block;font-weight:600;margin:12px 0 4px}select,input,textarea{font:inherit;width:100%;padding:10px;border:1px solid #c9c9c9;border-radius:8px}
button,.btn{display:inline-block;width:100%;padding:14px 18px;border:0;border-radius:var(--radius);background:var(--accent);color:#fff;font:inherit;font-weight:700;cursor:pointer;text-align:center;text-decoration:none}
button[disabled]{background:#9db8f2;cursor:not-allowed}
.soldout{color:var(--warn);font-weight:600}.ok{color:var(--ok)}.muted{color:var(--muted)}.small{font-size:.88rem}
ul.bullets{padding-left:1.2em}details{border-top:1px solid var(--line);padding:12px 0}summary{cursor:pointer;font-weight:600}
.trust{display:grid;gap:6px;margin-top:16px;font-size:.92rem;color:var(--muted)}
table.cart{width:100%;border-collapse:collapse}table.cart td{border-bottom:1px solid var(--line);padding:10px 4px;vertical-align:middle}
table.cart input{width:64px}.notice{padding:12px;border-radius:var(--radius);background:#fff6e5;margin:12px 0}
footer.site{border-top:1px solid var(--line);padding:24px 0;font-size:.9rem;color:var(--muted)}footer.site a{color:var(--muted);margin-right:14px;display:inline-block;white-space:nowrap}
.prose{max-width:720px}
`;

/**
 * Browser code. The cart lives in localStorage and holds only SKUs and quantities: the API
 * recomputes every price, so nothing the browser sends can lower what a customer pays.
 */
export const JS = `
(function(){
"use strict";
var CFG=window.__STORE__||{};var KEY="cart_v1",UTM="utm_v1";
function $(s,r){return (r||document).querySelector(s)}function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function money(c){return new Intl.NumberFormat("en-US",{style:"currency",currency:CFG.currency||"USD"}).format(c/100)}
function load(k,d){try{var v=JSON.parse(localStorage.getItem(k)||"null");return v==null?d:v}catch(e){return d}}
function save(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}
function cart(){var c=load(KEY,[]);return Array.isArray(c)?c.filter(function(i){return i&&typeof i.sku==="string"&&i.qty>0}):[]}
function setCart(c){save(KEY,c);count()}
function count(){var n=cart().reduce(function(s,i){return s+i.qty},0);$$("[data-cart-count]").forEach(function(e){e.textContent=n?"("+n+")":""})}
function text(el,s){if(el)el.textContent=s}
function api(path,body){return fetch(CFG.apiUrl+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(j){return{status:r.status,body:j}})})}
function fmtDate(d){return d.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"})}
function addDays(n){var d=new Date();d.setDate(d.getDate()+n);return d}

// Remember where the visitor came from, so sales can be counted by channel.
(function(){var p=new URLSearchParams(location.search),u={},any=false;["utm_source","utm_medium","utm_campaign","utm_content","utm_term"].forEach(function(k){var v=p.get(k);if(v){u[k]=v.slice(0,100);any=true}});if(any)save(UTM,u)})();

// Real delivery window, from handling days plus the supplier's transit days.
$$("[data-delivery]").forEach(function(el){var lo=+el.getAttribute("data-min"),hi=+el.getAttribute("data-max");if(lo&&hi){text($("[data-delivery-dates]",el),fmtDate(addDays(lo))+" \\u2013 "+fmtDate(addDays(hi)))}});

// Product page.
var form=$("form[data-add]");
if(form){
  var pick=$("select[name=sku]",form),qtyBoxes=$$("input[name=qty]",form),btn=$("button",form);
  function variant(){var o=pick?pick.options[pick.selectedIndex]:form;return{sku:o.getAttribute("data-sku")||o.value,price:+o.getAttribute("data-price"),ok:o.getAttribute("data-available")==="1"}}
  function refresh(){var v=variant();btn.disabled=!v.ok;btn.textContent=v.ok?"Add to cart":"Sold out";$$(".tier",form).forEach(function(l){var i=$("input",l);l.classList.toggle("sel",i.checked)})}
  if(pick)pick.addEventListener("change",refresh);qtyBoxes.forEach(function(q){q.addEventListener("change",refresh)});refresh();
  form.addEventListener("submit",function(e){e.preventDefault();var v=variant();if(!v.ok)return;var q=$("input[name=qty]:checked",form);var qty=q?+q.value:1;var c=cart(),f=null;c.forEach(function(i){if(i.sku===v.sku)f=i});if(f)f.qty=Math.min(10,f.qty+qty);else c.push({sku:v.sku,qty:qty});setCart(c);location.href="/cart/"});
}

// Cart page.
var table=$("[data-cart]");
if(table){
  var catalog={};
  fetch("/assets/catalog.json").then(function(r){return r.json()}).then(function(j){catalog=j;draw()});
  function unit(info,qty){var best=info.price;(info.tiers||[]).forEach(function(t){if(qty>=t.qty)best=t.unit});return best}
  function draw(){
    var c=cart(),body=$("tbody",table),total=0;body.innerHTML="";
    c.forEach(function(i,idx){var info=catalog[i.sku];var tr=document.createElement("tr");
      if(!info){tr.innerHTML="<td colspan=4></td>";text(tr.firstChild,"An item in your cart is no longer sold.");body.appendChild(tr);return}
      var u=unit(info,i.qty);total+=u*i.qty;
      var td1=document.createElement("td");var a=document.createElement("a");a.href=info.url;a.textContent=info.title;td1.appendChild(a);
      var td2=document.createElement("td");var inp=document.createElement("input");inp.type="number";inp.min="0";inp.max="10";inp.value=String(i.qty);inp.setAttribute("aria-label","Quantity");
      inp.addEventListener("change",function(){var n=Math.max(0,Math.min(10,parseInt(inp.value,10)||0));var cc=cart();if(n===0)cc.splice(idx,1);else cc[idx].qty=n;setCart(cc);draw()});td2.appendChild(inp);
      var td3=document.createElement("td");td3.textContent=money(u)+(u<info.price?" each (bundle price)":" each");
      var td4=document.createElement("td");td4.textContent=money(u*i.qty);
      [td1,td2,td3,td4].forEach(function(t){tr.appendChild(t)});body.appendChild(tr)});
    text($("[data-cart-total]"),money(total));
    var b=$("[data-checkout]");b.disabled=c.length===0;$("[data-cart-empty]").hidden=c.length>0;
  }
  $("[data-checkout]").addEventListener("click",function(){
    var b=this;b.disabled=true;b.textContent="Starting secure checkout\\u2026";var msg=$("[data-cart-msg]");msg.hidden=true;
    api("/api/checkout",{items:cart(),utm:load(UTM,undefined),channel:(load(UTM,{})||{}).utm_source}).then(function(r){
      if(r.body&&r.body.status==="ok"){location.href=r.body.url;return}
      msg.hidden=false;text($("p",msg),(r.body&&r.body.message)||"Checkout is not available right now. Please try again shortly.");
      $("[data-waitlist]").hidden=!(r.body&&r.body.status==="closed");
      b.disabled=false;b.textContent="Checkout";
    }).catch(function(){msg.hidden=false;text($("p",msg),"We could not reach checkout. Please try again.");b.disabled=false;b.textContent="Checkout"});
  });
}

// Waitlist, order tracking and support forms.
function wire(sel,path,fields,done){var f=$(sel);if(!f)return;f.addEventListener("submit",function(e){e.preventDefault();var body={};fields.forEach(function(k){var el=f.elements.namedItem(k);if(el)body[k]=el.value});var out=$("[data-out]",f);text(out,"Sending\\u2026");api(path,body).then(function(r){done(r,out)}).catch(function(){text(out,"Something went wrong. Please try again.")})})}
wire("form[data-waitlist]","/api/waitlist",["email","productId"],function(r,o){text(o,r.status===200?"Thanks. We will email you when ordering opens again.":"Please check your email address.")});
wire("form[data-track]","/api/order-status",["code","email"],function(r,o){if(r.status!==200){text(o,"We could not find an order with that number and email.");return}var b=r.body;text(o,b.message+(b.trackingNumber?" Tracking: "+b.trackingNumber+(b.carrier?" ("+b.carrier+")":""):"")+(b.promisedBy?" Expected by "+b.promisedBy+".":""))});
wire("form[data-support]","/api/support",["email","code","message"],function(r,o){text(o,r.status===200?(r.body.outcome==="auto_resolved"?"We emailed you your order status.":"Thanks. A person will reply by email, usually within one business day."):"Please fill in your email and message.")});

// Thank-you page.
var thanks=$("[data-thanks]");if(thanks){setCart([]);var id=new URLSearchParams(location.search).get("order")||"";var code=id.replace(/-/g,"").slice(0,10).toUpperCase();if(/^[0-9A-F]{10}$/.test(code)){text($("[data-order-code]"),code);$("[data-order-line]").hidden=false}}

count();
})();
`;
