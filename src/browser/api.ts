export function el<T extends HTMLElement=HTMLElement>(id:string){return document.getElementById(id)! as T;}
export async function api<T=any>(path:string,token='',body?:unknown):Promise<T>{
  const response=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',
    headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},
    body:body===undefined?undefined:JSON.stringify(body)});
  const value=await response.json();
  if(!response.ok)throw new Error(value.error??'Request failed.');
  return value;
}
export function message(id:string,text:string,error=false){const target=el(id);target.textContent=text;target.classList.toggle('error',error);}
export const money=(amount:number)=>new Intl.NumberFormat('en-AU',{style:'currency',currency:'AUD',currencyDisplay:'code'}).format(amount/100);
