let reviewModel;
let reviewBusy = false;
let reviewDirty = false;
let replacement;
let reviewSequence = 0;

async function reviewApi(path, body) {
  const response = await fetch(path, body === undefined ? {} : json('POST',body));
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) { authenticated = false; updateConnection(); }
    if (response.status === 429) startCooldown(data.retryAt);
    const error = new Error(data.error || 'The cart could not be refreshed.');
    error.status = response.status; error.code = data.code; error.detail = data.detail; throw error;
  }
  return data;
}
function setReviewBusy(busy) {
  reviewBusy = busy;
  for (const button of $('order-review').querySelectorAll('button:not(.icon-button), input, select')) button.disabled = busy || button.classList.contains('checkout-disabled');
  $('confirm-replace-cart').disabled = busy;
  $('cancel-replace-cart').disabled = busy;
  renderCoupons();
  if (!busy) $('update-review-cart').disabled = !reviewModel || !reviewModel.items.length || reviewModel.status === 'uncertain' || reviewModel.items.some(i => i.blocked);
}
async function openReview(cardId) {
  if (!activeChat || reviewBusy) return;
  const sequence = ++reviewSequence;
  reviewModel = undefined; reviewDirty = false; replacement = undefined;
  $('review-title').textContent = 'Preparing your meal…';
  for (const id of ['review-items','review-bill','review-coupons']) $(id).replaceChildren();
  $('review-status').textContent = 'Checking available sizes and customizations. Your cart has not been changed.';
  $('review-address').textContent = '';
  $('order-review').showModal(); setReviewBusy(true);
  try {
    const result = await reviewApi('/api/reviews',{chatId:activeChat.id,cardId});
    if (sequence !== reviewSequence) return;
    reviewModel = result; renderReview();
    if(typeof invalidateApproval==='function') invalidateApproval();
  } catch(error) { if (sequence === reviewSequence) $('review-status').textContent = error.message; }
  finally { if (sequence === reviewSequence) setReviewBusy(false); }
}
function markReviewDirty() {
  reviewDirty = true;
  if(typeof invalidateApproval==='function') invalidateApproval();
  $('review-status').textContent = 'You have changes. Update the cart to verify availability and the new total.';
  renderBill();
}
function renderReview() {
  const draft = reviewModel;
  $('review-title').textContent = draft.restaurant;
  $('review-address').textContent = `Deliver to: ${draft.addressLabel || (mode === 'mock' ? 'Demo home' : 'Your selected saved address')}`;
  $('review-items').replaceChildren();
  for (const item of draft.items) {
    const section = node('section','review-item');
    const heading = node('div','review-item-heading');
    heading.append(node('h3','',item.name),node('span','',`${money(item.unitPrice)} menu estimate`));
    section.append(heading);
    const controls = node('div','review-quantity');
    const quantityLabel = node('label','','Quantity');
    const quantity = node('input'); quantity.type = 'number'; quantity.min = '1'; quantity.max = '6'; quantity.value = item.quantity;
    quantity.setAttribute('aria-label',`Quantity for ${item.name}`);
    quantity.addEventListener('change',()=>{
      item.quantity = Number(quantity.value); item.reuseConfirmed = false; markReviewDirty(); renderReview();
    });
    quantityLabel.append(quantity);
    const remove = node('button','subtle','Remove');
    remove.addEventListener('click',()=>{ draft.items = draft.items.filter(i=>i.id!==item.id); markReviewDirty(); renderReview(); });
    controls.append(quantityLabel,remove); section.append(controls);
    if (item.blocked) section.append(node('p','review-warning',item.blocked));
    for (const group of item.variants) {
      const label = node('label','',group.name+' · required'); const select = node('select');
      const placeholder = node('option','','Choose an option'); placeholder.value = ''; select.append(placeholder);
      for (const choice of group.choices) {
        const option = node('option','',choice.name+(choice.price ? ` · ${money(choice.price)}` : ''));
        option.value = choice.id;
        option.disabled = Boolean(choice.dependsOn && item.selectedVariants[choice.dependsOn.groupId]!==choice.dependsOn.variationId);
        select.append(option);
      }
      select.value = item.selectedVariants[group.id] || '';
      select.addEventListener('change',()=>{
        if (select.value) item.selectedVariants[group.id]=select.value; else delete item.selectedVariants[group.id];
        // A size/crust change invalidates dependent choices and all previous add-ons.
        for (const g of item.variants) {
          const c = g.choices.find(choice=>choice.id===item.selectedVariants[g.id]);
          if (c?.dependsOn && item.selectedVariants[c.dependsOn.groupId]!==c.dependsOn.variationId) delete item.selectedVariants[g.id];
        }
        item.selectedAddons={};item.addons=[];item.reuseConfirmed=false;
        markReviewDirty();renderReview();
      });
      label.append(select);section.append(label);
    }
    if (!item.addons.length && item.variants.length) section.append(node('p','settings-note','Choose your variants and update the cart to see valid add-ons.'));
    for (const group of item.addons) {
      const fieldset = node('fieldset','review-addon-group');
      fieldset.append(node('legend','',`${group.name}${group.min ? ` · choose at least ${group.min}` : ' · optional'}${group.max ? `, up to ${group.max}` : ''}`));
      for (const choice of group.choices) {
        const label = node('label','checkbox-row');const check = node('input');check.type='checkbox';
        check.checked=(item.selectedAddons[group.id]||[]).includes(choice.id);
        check.addEventListener('change',()=>{
          const ids=new Set(item.selectedAddons[group.id]||[]);if(check.checked) ids.add(choice.id);else ids.delete(choice.id);
          item.selectedAddons[group.id]=[...ids];item.reuseConfirmed=false;markReviewDirty();renderReview();
        });
        label.append(check,document.createTextNode(`${choice.name}${choice.price ? ` · ${money(choice.price)}` : ''}`));fieldset.append(label);
      }
      section.append(fieldset);
    }
    if (item.quantity>1 && (item.variants.length || Object.values(item.selectedAddons).some(ids=>ids.length))) {
      const label=node('label','checkbox-row reuse-confirmation');const check=node('input');check.type='checkbox';check.checked=item.reuseConfirmed;
      check.addEventListener('change',()=>{item.reuseConfirmed=check.checked;markReviewDirty();});
      label.append(check,document.createTextNode(`Use these same customizations for all ${item.quantity} units.`));section.append(label);
    }
    $('review-items').append(section);
  }
  if (!draft.items.length) $('review-items').append(node('p','review-warning','All items were removed. Open a recommendation card to start another review.'));
  renderBill(); renderCoupons();
  $('review-status').textContent = reviewDirty ? 'Changes are not saved to Swiggy yet. Update the cart to refresh the bill.' : draft.warning || (draft.status==='verified' ? 'Cart verified. Review the bill below; no order has been placed.' : draft.status==='uncertain' ? 'The last update is unverified. Refresh the cart before making further changes.' : 'Your cart has not been changed by opening this review.');
  setReviewBusy(reviewBusy);
}
function renderBill() {
  const target=$('review-bill');target.replaceChildren();
  if (!reviewModel?.cart) return;
  const cart=reviewModel.cart;
  target.append(node('h3','',cart.demo ? 'Demo bill · sample charges' : reviewDirty ? 'Previous bill · update to recalculate' : 'Swiggy cart bill'));
  if (reviewModel.status!=='verified') {
    const summary=node('p','review-warning', 'The live cart is not fully verified for this selection.');target.append(summary);
    for(const item of cart.items) target.append(node('p','settings-note',`${item.quantity} × ${item.name}`));
  }
  const p=cart.pricing;
  if(!p){target.append(node('p','settings-note','Swiggy has not returned a complete bill yet. No total has been estimated here.'));return;}
  const rows=[['Item subtotal',p.subtotal],['Delivery',p.delivery],['Taxes, packaging & other charges',p.taxesAndCharges]];
  if(p.packaging!==undefined){rows[2][0]='Taxes & other charges';rows.push(['Packaging',p.packaging]);}
  if(p.discount>0) rows.push([p.coupon ? `Coupon · ${p.coupon}` : 'Discount',-p.discount]);
  rows.push(['Total',p.total]);
  for(const [label,value] of rows){const row=node('div',`bill-row${label==='Total' ? ' bill-total' : ''}`);row.append(node('span','',label),node('strong','',money(value)));target.append(row);}
  if(reviewModel.budget && p.total>reviewModel.budget) target.append(node('p','review-warning',`This is ${money(p.total-reviewModel.budget)} above your ${money(reviewModel.budget)} budget.`));
  target.append(node('p','settings-note',`Last checked ${new Date(cart.checkedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}. Refresh if you change the address or cart elsewhere.`));
}
function renderCoupons(){
  const target=$('review-coupons');target.replaceChildren();
  if(!reviewModel) return;
  target.append(node('h3','','Coupons & offers'));
  if(!reviewModel.cart?.items?.length){
    target.append(node('p','settings-note','Update the cart and verify the bill to check available coupons.'));
    return;
  }
  const coupons=reviewModel.coupons || [];
  const state=reviewModel.couponState || (coupons.length ? 'loaded' : 'not_loaded');
  if(state==='failed') target.append(node('p','review-warning',`Offers could not be loaded. ${reviewModel.couponError || 'Please retry.'}`));
  else if(state==='loaded' && !coupons.length) target.append(node('p','settings-note','Swiggy returned no coupons for this cart at the moment.'));
  else if(state==='not_loaded') target.append(node('p','settings-note','Coupons have not been checked for this cart yet.'));
  if(reviewDirty) target.append(node('p','settings-note','Save your item changes to refresh coupon eligibility.'));
  else if(reviewModel.status!=='verified') target.append(node('p','review-warning','Verify the delivery address, items and bill before applying a coupon.'));
  const retry=node('button','subtle',state==='failed' ? 'Retry loading coupons' : 'Check coupons');
  retry.disabled=reviewBusy || reviewDirty || reviewModel.status==='uncertain';
  retry.addEventListener('click',()=>void runReviewAction('refresh'));
  target.append(retry);
  if(reviewModel.status==='verified' && !reviewDirty){
    const best=node('button','subtle','Apply best supported coupon');best.disabled=reviewBusy;
    best.addEventListener('click',()=>void runReviewAction('best-coupon',{version:reviewModel.version,requestId:crypto.randomUUID()}));target.append(best);
    if(reviewModel.cart?.pricing?.discount>0){const remove=node('button','subtle','Remove coupon');remove.disabled=reviewBusy;
      remove.addEventListener('click',()=>{if(window.confirm('Remove this discount and verify the new total?'))void runReviewAction('remove-coupon',{version:reviewModel.version,requestId:crypto.randomUUID()});});target.append(remove);}
  }
  for(const coupon of coupons){
    const section=node('section','review-coupon');section.append(node('strong','',`${coupon.code} · ${coupon.title}`),node('p','settings-note',coupon.description));
    if(coupon.reason) section.append(node('p','settings-note',coupon.reason));
    const button=node('button','subtle',reviewModel.cart?.pricing?.coupon===coupon.code ? 'Applied' : 'Apply coupon');
    button.disabled=reviewBusy || reviewDirty || !coupon.eligible || reviewModel.status!=='verified' || reviewModel.cart?.pricing?.coupon===coupon.code;
    button.addEventListener('click',()=>{if(reviewModel.cart?.pricing?.discount>0 && !window.confirm('This replaces your current discount. Exact comparison may be unavailable. Apply this coupon and verify the bill?'))return;void runReviewAction('coupon',{version:reviewModel.version,requestId:crypto.randomUUID(),couponCode:coupon.code});});section.append(button);target.append(section);
  }
}
async function runReviewAction(action,body={}){
  if(reviewBusy || !reviewModel) return;
  setReviewBusy(true);$('review-status').textContent=action==='refresh' ? 'Reading your Swiggy cart…' : 'Updating your Swiggy cart and checking the bill…';
  try{
    reviewModel=await reviewApi(`/api/reviews/${reviewModel.id}/${action}`,body);
    reviewDirty=false;replacement=undefined;renderReview();
    if(typeof invalidateApproval==='function') invalidateApproval();
  }catch(error){
    if(error.code==='REPLACE_CART'){
      replacement={body,token:error.detail.token};$('existing-cart').replaceChildren();
      if(error.detail.cart.restaurant) $('existing-cart').append(node('strong','',error.detail.cart.restaurant));
      for(const item of error.detail.cart.items) $('existing-cart').append(node('p','',`${item.quantity} × ${item.name}`));
      if(!$('replace-cart').open) $('replace-cart').showModal();
    }else{
      // Reload only our local draft status; never replay an uncertain mutation.
      try{const saved=await reviewApi(`/api/reviews/${reviewModel.id}`);if(saved.status==='uncertain'){reviewModel=saved;reviewDirty=false;renderReview();}}catch{/* preserve the original error */}
    }
    $('review-status').textContent=error.message;
  }finally{setReviewBusy(false);}
}
$('update-review-cart').addEventListener('click',()=>{
  if(!reviewModel)return;
  const items=reviewModel.items.map(i=>({id:i.id,quantity:i.quantity,variants:i.selectedVariants,addons:i.selectedAddons,reuseConfirmed:i.reuseConfirmed}));
  void runReviewAction('cart',{version:reviewModel.version,requestId:crypto.randomUUID(),items});
});
$('refresh-review-cart').addEventListener('click',()=>{
  if(reviewDirty && !window.confirm('Discard your unsaved changes and read the current Swiggy cart?')) return;
  void runReviewAction('refresh');
});
$('confirm-replace-cart').addEventListener('click',()=>{
  if(!replacement || reviewBusy)return;
  const body={...replacement.body,replaceToken:replacement.token};$('replace-cart').close();void runReviewAction('cart',body);
});
$('cancel-replace-cart').addEventListener('click',()=>{replacement=undefined;$('replace-cart').close();$('review-status').textContent='Existing cart kept. Your Swiggy cart was not changed.';});
$('close-review').addEventListener('click',()=>{if(!reviewBusy)$('order-review').close();});
$('order-review').addEventListener('cancel',event=>{if(reviewBusy){event.preventDefault();$('review-status').textContent='A cart operation is in progress. Please wait for verification.';}});
