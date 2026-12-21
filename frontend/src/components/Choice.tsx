import { Children, isValidElement, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconChevronDown } from "./Icons";

export type Item = {value:string; label:string; disabled?:boolean; code?:string};
type Field = {id?:string; disabled?:boolean; "aria-label"?:string; className?:string};
type ChoiceProps = Field & {value:string | number; children:ReactNode; onChange:(value:string)=>void};

// The existing option declarations supply data only. No browser picker is rendered.
export function Choice({children,value,onChange,...field}:ChoiceProps) {
  const items:Item[] = [];
  Children.forEach(children, child=>{
    if (!isValidElement<{value?:string|number; disabled?:boolean; children:ReactNode}>(child)) return;
    const label=Children.toArray(child.props.children).join("").trim();
    items.push({label, value:String(child.props.value ?? label), disabled:child.props.disabled});
  });
  return <ChoiceMenu {...field} items={items} values={[String(value)]} onPick={onChange}/>;
}

export function nextItem(items:Item[], current:number, step:number) {
  for (let i=1; i<=items.length; i++) {
    const index=(current+step*i+items.length)%items.length;
    if (!items[index].disabled) return index;
  }
  return -1;
}

export function ChoiceMenu({items,values,onPick,multiple,placeholder="请选择",className="",...field}:Field & {
  items:Item[]; values:string[]; onPick:(value:string)=>void; multiple?:boolean; placeholder?:string;
}) {
  const trigger=useRef<HTMLButtonElement>(null);
  const menu=useRef<HTMLDivElement>(null);
  const search=useRef({text:"",at:0});
  const listId=useId();
  const [cursor,setCursor]=useState(-1);
  const selected=items.filter(item=>values.includes(item.value));
  const text=selected.map(item=>item.label).join("、") || placeholder;
  const open=cursor>=0 && !field.disabled && !!items[cursor];
  const active=items[cursor]?.disabled ? nextItem(items,cursor,1) : cursor;
  const close=()=>{setCursor(-1);search.current.text=""};
  const show=(direction=1)=>{
    const index=items.findIndex(item=>!item.disabled && values.includes(item.value));
    setCursor(index>=0 ? index : nextItem(items,direction>0?-1:0,direction));
  };
  const choose=(item?:Item)=>{
    if (!item || item.disabled || trigger.current?.matches(":disabled")) return;
    if (!multiple) close();
    trigger.current?.focus({preventScroll:true});
    if (multiple || !values.includes(item.value)) onPick(item.value);
  };

  useLayoutEffect(()=>{
    if (!open) {
      if (cursor>=0) close();
      return;
    }
    const button=trigger.current!, panel=menu.current!;
    function place(){
      const r=button.getBoundingClientRect();
      const w=document.documentElement.clientWidth, h=window.innerHeight;
      if (!r.width || r.bottom<0 || r.top>h || button.matches(":disabled")) {close();return}
      const below=h-r.bottom-14, above=r.top-14;
      panel.style.minWidth=Math.min(Math.max(r.width,168),w-16)+"px";
      const up=below<Math.min(panel.scrollHeight+2,312) && above>below;
      panel.style.maxHeight=Math.min(312,Math.max(0,up?above:below))+"px";
      panel.style.left=Math.max(8,Math.min(r.left,w-panel.offsetWidth-8))+"px";
      panel.style.top=(up?r.top-6-panel.offsetHeight:r.bottom+6)+"px";
    }
    function outside(e:PointerEvent) {
      if (!button.contains(e.target as Node) && !panel.contains(e.target as Node)) close();
    }
    place();
    const observer=new ResizeObserver(place);
    observer.observe(button);
    observer.observe(panel);
    window.addEventListener("resize",place);
    document.addEventListener("scroll",place,true);
    document.addEventListener("pointerdown",outside,true);
    return ()=>{
      observer.disconnect();
      window.removeEventListener("resize",place);
      document.removeEventListener("scroll",place,true);
      document.removeEventListener("pointerdown",outside,true);
    };
  },[open]);

  useLayoutEffect(()=>{
    if (!open) return;
    const list=menu.current!, row=list.children[active] as HTMLElement;
    if (!row) return;
    if (row.offsetTop<list.scrollTop) list.scrollTop=row.offsetTop;
    else if (row.offsetTop+row.offsetHeight>list.scrollTop+list.clientHeight)
      list.scrollTop=row.offsetTop+row.offsetHeight-list.clientHeight;
  },[open,active]);

  function keydown(e:KeyboardEvent<HTMLButtonElement>){
    const key=e.key;
    if (key==="Tab") {close();return}
    if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
    if (key==="Escape" && !open) return;
    if (key==="Escape") close();
    else if (key==="Enter" || key===" ") {
      if (!e.repeat) open ? choose(items[active]) : show();
    } else if (key==="ArrowDown" || key==="ArrowUp") {
      const step=key==="ArrowDown"?1:-1;
      open ? setCursor(nextItem(items,active,step)) : show(step);
    } else if (key==="Home" || key==="End") {
      setCursor(key==="Home"?nextItem(items,-1,1):nextItem(items,0,-1));
    } else if (key.length===1) {
      const now=Date.now(), prefix=key.toLowerCase();
      const term=(now-search.current.at<700?search.current.text:"")+prefix;
      const match=(query:string)=>items.findIndex(item=>!item.disabled && item.label.toLowerCase().startsWith(query));
      const index=match(term);
      search.current={text:index<0?prefix:term,at:now};
      const target=index<0?match(prefix):index;
      if (target>=0) setCursor(target);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  return <>
    <button {...field} type="button" ref={trigger} role="combobox" aria-expanded={open}
      aria-haspopup="listbox" aria-controls={open?listId:undefined}
      aria-activedescendant={open && active>=0?listId+"-"+active:undefined}
      disabled={field.disabled || !items.some(item=>!item.disabled)}
      className={className+" choice-trigger"} title={text}
      onBlur={close} onKeyDown={keydown} onClick={e=>{
        e.currentTarget.focus({preventScroll:true});
        open ? close() : show();
      }}>
      <span>{text}</span><IconChevronDown size={16}/>
    </button>
    {open && createPortal(
      <div className="choice-menu" ref={menu} id={listId} role="listbox"
        aria-label={field["aria-label"] || trigger.current?.labels?.[0]?.innerText || text}
        aria-multiselectable={multiple || undefined}
        onMouseDown={e=>e.preventDefault()} onClick={e=>{e.preventDefault();e.stopPropagation()}}>
        {items.map((item,i)=>{
          const checked=values.includes(item.value);
          return <div id={listId+"-"+i} key={i} role="option" aria-selected={checked}
            aria-disabled={item.disabled || undefined} data-active={i===active || undefined}
            onPointerMove={e=>{if (e.pointerType==="mouse" && !item.disabled) setCursor(i)}}
            onClick={()=>choose(item)}>
            <span className="choice-mark">{checked && <IconCheck size={15}/>}</span>
            {item.code && <span className="choice-code">{item.code}</span>}
            <span>{item.code?item.label.slice(item.code.length+1):item.label}</span>
          </div>;
        })}
      </div>,trigger.current?.closest('[role="dialog"]') ?? document.body)}
  </>;
}
