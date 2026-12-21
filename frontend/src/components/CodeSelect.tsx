import type { CodeItem } from "../types";
import { ChoiceMenu } from "./Choice";

interface CodeSelectProps {
  options: CodeItem[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  multiple?: boolean;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
}

export function CodeSelect({
  options,
  value,
  onChange,
  disabled = false,
  multiple = true,
  placeholder = "选择人工定码",
  id,
  ariaLabel = "人工定码",
}: CodeSelectProps) {
  const items=options.map(o=>({value:o.id,code:o.id,label:o.id+" "+o.label}));
  return <ChoiceMenu id={id} className="input" aria-label={ariaLabel} items={items} values={value}
    disabled={disabled} multiple={multiple}
    placeholder={items.length?placeholder:"请先导入编码表"}
    onPick={code=>{
      if (!multiple) {onChange([code]);return}
      onChange(value.includes(code) ? value.filter(v=>v!==code)
        : options.filter(o=>value.includes(o.id)||o.id===code).map(o=>o.id));
    }}/>;
}
