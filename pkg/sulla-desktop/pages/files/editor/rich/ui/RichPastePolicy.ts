// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DOMParser, Fragment, Slice, type Mark, type Node as ProseMirrorNode, type Schema } from 'prosemirror-model';
import { RichDocumentEngine } from '../engine/RichDocumentEngine';

type RichClipboardData=Pick<DataTransfer,'getData'>&Partial<Pick<DataTransfer,'types'>>;

/** Imports clean rich HTML or Markdown while discarding browser-specific presentation metadata. */
export class RichPastePolicy {
  textFrom(clipboard:RichClipboardData|null):string{
    return clipboard?.getData('text/plain')??'';
  }

  htmlFrom(clipboard:RichClipboardData|null):string{
    if(!clipboard||!Array.from(clipboard.types??[]).includes('text/html'))return'';
    return clipboard.getData('text/html')??'';
  }

  isMarkdownText(value:string):boolean{
    return /(?:^|\n)\s*(?:#{1,6}\s|[-+*]\s|\d+[.)]\s|\[\s?\]\s|>\s?|```|---\s*$)|\*\*[^*]+\*\*|_[^_]+_|`[^`]+`/m.test(value);
  }

  isUrl(value:string):boolean{return /^(?:https?:\/\/|www\.)\S+$/i.test(value.trim())}

  sliceFromHtml(html:string,schema:Schema):Slice|null{
    if(!html)return null;
    const template=document.createElement('template');
    template.innerHTML=html;
    template.content.querySelectorAll('script,style,iframe,object,embed,svg,math,form,meta,link').forEach(element=>element.remove());
    this.cleanClipboardAttributes(template.content);
    const parsed=DOMParser.fromSchema(schema).parseSlice(template.content);
    return parsed.content.size?this.cleanSlice(new Slice(parsed.content,0,0),schema):null;
  }

  sliceFromMarkdown(source:string,schema:Schema):Slice|null{
    if(!source||!this.isMarkdownText(source))return null;
    const document=new RichDocumentEngine(schema).load(source).doc;
    if(!document.content.size)return null;
    return this.cleanSlice(new Slice(document.content,0,0),schema);
  }

  private cleanClipboardAttributes(root:ParentNode):void{
    this.unwrapNormalWeightBoldWrappers(root);
    const allowed=new Set(['href','src','alt','title','start','type','checked']);
    root.querySelectorAll('*').forEach(element=>{
      for(const attribute of Array.from(element.attributes)){
        if(!allowed.has(attribute.name.toLowerCase()))element.removeAttribute(attribute.name);
      }
    });
  }

  private unwrapNormalWeightBoldWrappers(root:ParentNode):void{
    for(const element of Array.from(root.querySelectorAll('b,strong'))){
      if(!this.hasNormalFontWeight(element))continue;
      const parent=element.parentNode;
      if(!parent)continue;
      while(element.firstChild)parent.insertBefore(element.firstChild,element);
      parent.removeChild(element);
    }
  }

  private hasNormalFontWeight(element:Element):boolean{
    const inlineWeight=(element as HTMLElement).style?.fontWeight??'';
    const computedWeight=element.ownerDocument.defaultView?.getComputedStyle(element).fontWeight??'';
    return [inlineWeight,computedWeight].some(weight=>{
      const normalized=weight.trim().toLowerCase();
      return normalized==='normal'||Number(normalized)===400;
    });
  }

  private cleanSlice(slice:Slice,schema:Schema):Slice{
    const nodes:ProseMirrorNode[]=[];
    slice.content.forEach(node=>nodes.push(this.cleanNode(node,schema)));
    return new Slice(Fragment.fromArray(nodes),slice.openStart,slice.openEnd);
  }

  private cleanNode(node:ProseMirrorNode,schema:Schema):ProseMirrorNode{
    const marks:Mark[]=node.marks.map(mark=>{
      const attrs={...mark.attrs};
      if('sourceRange'in attrs)attrs.sourceRange=null;
      return mark.type.create(attrs);
    });
    if(node.isText)return schema.text(node.text??'',marks);
    const attrs={...node.attrs};
    if('sourceRange'in attrs)attrs.sourceRange=null;
    if('checkboxRange'in attrs)attrs.checkboxRange=null;
    if('prefix'in attrs)attrs.prefix='';
    if('trailing'in attrs)attrs.trailing='';
    if('trailingPlaceholder'in attrs)attrs.trailingPlaceholder=false;
    const children:ProseMirrorNode[]=[];
    node.content.forEach(child=>children.push(this.cleanNode(child,schema)));
    return node.type.create(attrs,Fragment.fromArray(children),marks);
  }
}
