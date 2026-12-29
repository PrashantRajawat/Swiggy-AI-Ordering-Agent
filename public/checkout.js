let finalApproval;
let checkoutSubmitting=false;
function invalidateApproval(){
  finalApproval=undefined;
  $('review-payment').replaceChildren();
  $('checkout-mode').textContent=mode==='mock'?'DEMO · simulated purchase':'LIVE · real order costs';
  $('prepare-payment').disabled=reviewDirty || reviewModel?.status!=='verified';
}
function paymentError(error){$('review-status').textContent=error.message;invalidateApproval();}
$('prepare-payment').addEventListener('click',async()=>{
  if(reviewBusy || reviewDirty || !reviewModel)return;
  const review=reviewModel;
  invalidateApproval();setReviewBusy(true);
  try{
    const {methods}=await reviewApi(`/api/reviews/${review.id}/payments`,{});
    const target=$('review-payment');target.append(node('h3','','Choose an eligible payment method'));
    if(!methods.length)target.append(node('p','','No supported payment methods are available for this cart. Complete checkout in Swiggy.'));
    for(const method of methods){
      const button=node('button','subtle',method.label);
      button.addEventListener('click',()=>void previewPayment(method.id));target.append(button);
    }
  }catch(error){paymentError(error);}finally{setReviewBusy(false);}
});
async function previewPayment(methodId){
  if(reviewBusy || !reviewModel)return;
  setReviewBusy(true);
  try{
    const review=reviewModel;
    const preview=await reviewApi(`/api/reviews/${review.id}/preview`,{version:review.version,methodId});
    finalApproval={...preview,reviewId:review.id,requestId:crypto.randomUUID()};
    const target=$('review-payment');target.replaceChildren();const box=node('section','final-summary');
    box.append(node('h3','',preview.summary.mode==='mock'?'Final demo review · simulated':'Final review · real purchase'),node('p','',preview.summary.restaurant));
    for(const item of preview.summary.items){
      const variants=item.variants.map(g=>g.choices.find(c=>c.id===item.selectedVariants[g.id])?.name).filter(Boolean);
      const extras=item.addons.flatMap(g=>(item.selectedAddons[g.id]||[]).map(id=>g.choices.find(c=>c.id===id)?.name)).filter(Boolean);
      box.append(node('p','',`${item.quantity} × ${item.name}${variants.length?' · '+variants.join(', '):''}${extras.length?' · Extras: '+extras.join(', '):''}`));
    }
    box.append(node('p','',`Deliver to: ${preview.summary.address}`));
    const p=preview.summary.pricing;
    for(const [label,amount] of [['Items',p.subtotal],['Delivery',p.delivery],['Taxes & charges',p.taxesAndCharges],['Packaging',p.packaging],['Discount',-p.discount]])if(amount!==undefined)box.append(node('p','',`${label}: ${money(amount)}`));
    box.append(node('p','',`Coupon: ${p.coupon || 'None'} · Payment: ${preview.method.label}`),node('p','',`Exact payable: ${money(preview.summary.payablePaise/100)} · ETA: verified after placement if available`),node('p','settings-note',preview.offerNotice),node('p','settings-note',`Approval expires at ${new Date(preview.expiresAt).toLocaleTimeString()}.`));
    const upi=preview.method.paymentMethod==='UPI';
    const submit=node('button','primary',`${preview.summary.mode==='mock'?'Simulate · ':''}${upi?'Continue to UPI':'Place order'} · ${money(preview.summary.payablePaise/100)} · ${preview.method.label}`);
    submit.addEventListener('click',()=>void submitApprovedOrder(submit));box.append(submit);target.append(box);
  }catch(error){paymentError(error);}finally{setReviewBusy(false);}
}
async function submitApprovedOrder(button){
  if(checkoutSubmitting || reviewBusy || reviewDirty || !finalApproval)return;
  if(Date.now()>=finalApproval.expiresAt){paymentError(new Error('Approval expired. Review the bill again.'));return;}
  checkoutSubmitting=true;button.disabled=true;setReviewBusy(true);
  const approval=finalApproval;finalApproval=undefined;
  try{
    const attempt=await reviewApi(`/api/reviews/${approval.reviewId}/submit`,{version:approval.version,approval:approval.approval,requestId:approval.requestId});
    $('review-payment').replaceChildren(node('p','',`Attempt ${attempt.id}: ${attempt.state}. Open order status for progress.`));
    await loadAttempts();
  }catch(error){$('review-status').textContent=`${error.message} Check order status before any further submission.`;await loadAttempts();}
  finally{checkoutSubmitting=false;setReviewBusy(false);}
}
function safePaymentLink(value,upi=false){
  try{const url=new URL(value);return upi?url.protocol==='upi:' && url.hostname==='pay':url.protocol==='https:' && ['mcp.swiggy.com','mcp-staging.swiggy.com'].includes(url.hostname);}catch{return false;}
}
async function loadAttempts(){
  try{
    const attempts=await request('/api/attempts');const target=$('order-history');target.replaceChildren();
    for(const a of attempts){
      const section=node('section','order-status-card');
      section.append(node('strong','',`${a.mode==='mock'?'DEMO · simulated':'LIVE'} · ${a.state}`));
      if(a.summary){section.append(node('p','',`${a.summary.restaurant} · ${money(a.summary.payablePaise/100)} · ${a.method.label}`),node('p','',`Deliver to: ${a.summary.address}`));}
      if(a.orderId)section.append(node('p','',`Order: ${a.orderId}`));
      if(a.tracking)section.append(node('p','',a.tracking));if(a.eta)section.append(node('p','',`ETA: ${a.eta}`));
      if(a.notice)section.append(node('p','review-warning',a.notice));
      if(a.state==='PLACED' && a.method.paymentMethod!=='UPI')section.append(node('p','','Payment due on delivery; you can also pay in Swiggy before arrival.'));
      if(['PENDING_PAYMENT','RESOLVING','UNKNOWN','SUBMITTING','REFUND_PENDING'].includes(a.state))section.append(node('p','review-warning','Do not submit another order or pay again while this attempt is unresolved.'));
      const refresh=node('button','subtle',a.recovery?'Reconnect & verify saved order':a.mode==='mock' && a.state==='PENDING_PAYMENT'?'Simulate payment success & check status':'Check status / tracking');
      refresh.disabled=Boolean(a.nextCheck && Date.now()<a.nextCheck);
      if(refresh.disabled) section.append(node('p','settings-note',`Next status check after ${new Date(a.nextCheck).toLocaleTimeString()}. Use Refresh statuses then.`));
      refresh.addEventListener('click',async()=>{refresh.disabled=true;try{await reviewApi(`/api/attempts/${a.id}/reconcile`,{});await loadAttempts();}catch(error){section.append(node('p','review-warning',error.message));refresh.disabled=false;}});
      section.append(refresh);target.append(section);
      if(a.state==='PENDING_PAYMENT' && !a.recovery){
        const detail=await request(`/api/attempts/${a.id}`);
        if(a.mode==='mock')section.append(node('p','','Demo payment handoff. No payment app is opened and no money is taken.'));
        else if(detail.instructions){
          const {url,upi}=detail.instructions;
          for(const [value,label,isUpi] of [[url,'Open Swiggy payment / QR instructions',false],[upi,'Open your UPI app',true]])if(value && safePaymentLink(value,isUpi)){
            const link=node('a','',label);link.href=value;link.rel='noopener noreferrer';link.target='_blank';section.append(link);
          }
          if(detail.qrSvg){const image=node('img','payment-qr');image.alt='Provider-issued UPI payment QR';image.src=`data:image/svg+xml;base64,${btoa(detail.qrSvg)}`;section.append(image);}
        }else section.append(node('p','','Payment instructions expired locally. Check this order in Swiggy; do not start a second payment.'));
      }
    }
  }catch(error){$('order-history').textContent=error.message;}
}
const refreshStatuses=node('button','subtle','Refresh order statuses');refreshStatuses.addEventListener('click',()=>void loadAttempts());$('order-history').before(refreshStatuses);
$('use-demo').addEventListener('click',()=>void switchMode('mock'));
$('use-live').addEventListener('click',()=>void switchMode('live'));
async function switchMode(mode){try{await request('/api/mode',json('POST',{mode}));localStorage.removeItem('crave-chat');location.reload();}catch(error){showError(error);}}
$('disconnect').addEventListener('click',async()=>{try{await request('/api/mcp/disconnect',json('POST',{}));localStorage.removeItem('crave-chat');location.reload();}catch(error){showError(error);}});
$('forget-memory').addEventListener('click',async()=>{
  if(!window.confirm('Forget preferences, order personalization and conversations? Unresolved transaction records are retained for safety.'))return;
  try{await request('/api/memory',{method:'DELETE'});localStorage.removeItem('crave-chat');location.reload();}catch(error){showError(error);}
});
$('learning').addEventListener('change',async()=>{try{profile=await request('/api/profile',json('PUT',{...profile,learning:$('learning').checked}));}catch(error){showError(error);}});
$('open-settings').addEventListener('click',async()=>{try{const {profile}=await request('/api/memory');$('learning').checked=profile.learning!==false;}catch(error){showError(error);}});
// Establish the session via app.js initialization before loading durable attempts.
void initAttempts();
async function initAttempts(){try{await appReady;await loadAttempts();}catch(error){showError(error);}}
