import{r as e}from"./rolldown-runtime-QTnfLwEv.js";import{r as t}from"./jsx-runtime-D53Pd0I-.js";import{M as n,N as r,j as i}from"./portal-scope--qdEC64n.js";var a=e(t(),1),o=(0,a.createContext)(void 0);function s(e){let t=(0,a.useContext)(o);return e?.store||t||n()}function c({children:e,store:t}){let n=(0,a.useRef)(null);return t?(0,a.createElement)(o.Provider,{value:t},e):(n.current===null&&(n.current=i()),(0,a.createElement)(o.Provider,{value:n.current},e))}var l=e=>typeof e?.then==`function`,u=e=>{e.status||(e.status=`pending`,e.then(t=>{e.status=`fulfilled`,e.value=t},t=>{e.status=`rejected`,e.reason=t}))},d=a.use||(e=>{if(e.status===`pending`)throw e;if(e.status===`fulfilled`)return e.value;throw e.status===`rejected`?e.reason:(u(e),e)}),f=new WeakMap,p=(e,t,n)=>{let i=r(e)[26],a=f.get(t);return a||(a=new Promise((r,o)=>{let s=t,c=e=>t=>{s===e&&r(t)},u=e=>t=>{s===e&&o(t)},d=()=>{try{let t=n();l(t)?(f.set(t,a),s=t,t.then(c(t),u(t)),i(e,t,d)):r(t)}catch(e){o(e)}};t.then(c(t),u(t)),i(e,t,d)}),f.set(t,a)),a};function m(e,t){let{delay:n,unstable_promiseStatus:r=!a.use}=t||{},i=s(t),[[o,c,f],m]=(0,a.useReducer)(t=>{let n=i.get(e);return Object.is(t[0],n)&&t[1]===i&&t[2]===e?t:[n,i,e]},void 0,()=>[i.get(e),i,e]),h=o;if((c!==i||f!==e)&&(m(),h=i.get(e)),(0,a.useEffect)(()=>{let t=i.sub(e,()=>{if(r)try{let t=i.get(e);l(t)&&u(p(i,t,()=>i.get(e)))}catch{}if(typeof n==`number`){console.warn(`[DEPRECATED] delay option is deprecated and will be removed in v3.

Migration guide:

Create a custom hook like the following.

function useAtomValueWithDelay<Value>(
  atom: Atom<Value>,
  options: { delay: number },
): Value {
  const { delay } = options
  const store = useStore(options)
  const [value, setValue] = useState(() => store.get(atom))
  useEffect(() => {
    const unsub = store.sub(atom, () => {
      setTimeout(() => setValue(store.get(atom)), delay)
    })
    return unsub
  }, [store, atom, delay])
  return value
}
`),setTimeout(m,n);return}m()});return m(),t},[i,e,n,r]),(0,a.useDebugValue)(h),l(h)){let t=p(i,h,()=>i.get(e));return r&&u(t),d(t)}return h}function h(e,t){let n=s(t);return(0,a.useCallback)((...t)=>{if(!(`write`in e))throw Error(`not writable atom`);return n.set(e,...t)},[n,e])}function g(e,t){return[m(e,t),h(e,t)]}var _=`room-zoom pl-[calc(206px/var(--room-desktop-zoom,1)-1rem)]`,v=`pl-[32px] max-md:pointer-coarse:pl-[40px]`,y=`select-none [app-region:drag] [-webkit-app-region:drag]`,b=`[app-region:no-drag] [-webkit-app-region:no-drag]`,x=`relative z-50 ${b}`,S=`room-zoom h-[calc(var(--room-app-chrome-row-height)/var(--room-desktop-zoom,1))]`,C=`flex ${S} items-center`,w=`room-zoom [--room-macos-chrome-control-y:calc(2px/var(--room-desktop-zoom,1))] [transform:translateY(var(--room-macos-chrome-control-y))]`;`${x}${w}`;var T={isFullScreen:!1};function E(){return typeof window>`u`?null:window.roomDesktop??window.bbDesktop??null}function D(e){return e?.platform===`macos`}function O({desktopInfo:e,windowState:t}){return D(e)&&!t.isFullScreen}function k(){return E()?.browser??null}function A(){return k()!==null}export{m as _,b as a,y as c,E as d,A as f,g,c as h,T as i,x as l,D as m,C as n,w as o,O as p,S as r,_ as s,v as t,k as u,h as v,s as y};