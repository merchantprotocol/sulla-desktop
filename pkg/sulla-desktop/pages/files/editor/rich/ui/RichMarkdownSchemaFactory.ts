// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Schema, type DOMOutputSpec, type MarkSpec, type Node as ProseMirrorNode, type NodeSpec, type ParseRule } from 'prosemirror-model';
import { MarkdownSchema } from '../engine/MarkdownSchema';
import { LinkTargetPolicy } from './LinkTargetPolicy';

/** Adds view-only DOM serializers without changing the engine-owned schema contract. */
export class RichMarkdownSchemaFactory {
  constructor(private readonly engineSchema:Schema=MarkdownSchema,private readonly linkTargets=new LinkTargetPolicy()){}

  create():Schema{
    const nodes:Record<string,NodeSpec>={},marks:Record<string,MarkSpec>={};
    this.engineSchema.spec.nodes.forEach((name,spec)=>{
      const adapted={...spec,parseDOM:spec.parseDOM??this.nodeParseRules(name),toDOM:spec.toDOM??(node=>this.nodeSpec(name,node))} as NodeSpec;
      nodes[name]=name==='frontMatter'?{...adapted,selectable:false}:adapted;
    });
    this.engineSchema.spec.marks.forEach((name,spec)=>{
      marks[name]={...spec,parseDOM:spec.parseDOM??this.markParseRules(name),toDOM:spec.toDOM??(mark=>this.markSpec(name,mark.attrs))};
    });
    return new Schema({nodes,marks});
  }

  private nodeParseRules(name:string):ParseRule[]{
    switch(name){
      case'paragraph':return[{tag:'p'}];
      case'heading':return Array.from({length:6},(_unused,index)=>({tag:`h${index+1}`,getAttrs:()=>({level:index+1,style:'atx',marker:'#'.repeat(index+1),prefix:'',sourceRange:null})}));
      case'blockquote':return[{tag:'blockquote',getAttrs:()=>({marker:'>',prefix:'> ',sourceRange:null})}];
      case'bulletList':return[{tag:'ul',getAttrs:()=>({marker:'-',tight:true,sourceRange:null})}];
      case'orderedList':return[{tag:'ol',getAttrs:element=>{
        const order=Number(element.getAttribute('start')??1)||1;
        return{order,delimiter:'.',marker:`${order}.`,tight:true,sourceRange:null};
      }}];
      case'listItem':return[{tag:'li',getAttrs:element=>{
        const checkbox=element.querySelector<HTMLInputElement>('input[type="checkbox"]');
        return{marker:'-',checked:checkbox?checkbox.checked:null,checkboxRange:null,sourceRange:null};
      }}];
      case'codeBlock':return[{tag:'pre',preserveWhitespace:'full',getAttrs:()=>({fenced:true,fenceChar:'`',fenceLength:3,fenceInfo:'',indent:'',sourceRange:null})}];
      case'horizontalRule':return[{tag:'hr',getAttrs:()=>({marker:'---',sourceRange:null})}];
      case'table':return[{tag:'table',getAttrs:()=>({sourceRange:null,align:[]})}];
      case'tableRow':return[{tag:'tr'}];
      case'tableCell':return[{tag:'td',getAttrs:element=>this.tableCellAttrs(element)},{tag:'th',getAttrs:element=>this.tableCellAttrs(element)}];
      case'hardBreak':return[{tag:'br',getAttrs:()=>({style:'literal',sourceRange:null})}];
      case'image':return[{tag:'img',getAttrs:element=>{
        const src=this.linkTargets.normalize(element.getAttribute('src')??'');
        return src?{src,alt:element.getAttribute('alt')??'',title:element.getAttribute('title'),sourceRange:null}:false;
      }}];
      default:return[];
    }
  }

  private markParseRules(name:string):ParseRule[]{
    switch(name){
      case'strong':return[{tag:'strong',getAttrs:()=>({delimiter:'**',sourceRange:null})},{tag:'b',getAttrs:()=>({delimiter:'**',sourceRange:null})}];
      case'em':return[{tag:'em',getAttrs:()=>({delimiter:'_',sourceRange:null})},{tag:'i',getAttrs:()=>({delimiter:'_',sourceRange:null})}];
      case'strike':return[{tag:'s',getAttrs:()=>({delimiter:'~~',sourceRange:null})},{tag:'del',getAttrs:()=>({delimiter:'~~',sourceRange:null})},{tag:'strike',getAttrs:()=>({delimiter:'~~',sourceRange:null})}];
      case'code':return[{tag:'code',getAttrs:()=>({delimiter:'`',sourceRange:null})}];
      case'link':return[{tag:'a[href]',getAttrs:element=>{
        const href=this.linkTargets.normalize(element.getAttribute('href')??'');
        return href?{href,title:element.getAttribute('title'),style:'inline',sourceRange:null}:false;
      }}];
      default:return[];
    }
  }

  private tableCellAttrs(element:HTMLElement):Record<string,unknown>{
    const alignment=element.style.textAlign||null;
    return{sourceRange:null,align:alignment,paddingLeft:'',paddingRight:'',leadingPipe:false,trailingPipe:false};
  }

  private nodeSpec(name:string,node:ProseMirrorNode):DOMOutputSpec{
    switch(name){
      case'paragraph':return['p',0];
      case'heading':return[`h${Math.min(6,Math.max(1,Number(node.attrs.level)||1))}`,0];
      case'blockquote':return['blockquote',0];
      case'bulletList':return['ul',0];
      case'orderedList':return['ol',node.attrs.order&&node.attrs.order!==1?{start:node.attrs.order}:{},0];
      case'listItem':return['li',0];
      case'codeBlock':return['pre',['code',0]];
      case'horizontalRule':return['hr'];
      case'table':return['table',0];
      case'tableRow':return['tr',0];
      case'tableHeader':return['th',node.attrs.align?{style:`text-align:${String(node.attrs.align)}`}:{},0];
      case'tableCell':return['td',node.attrs.align?{style:`text-align:${String(node.attrs.align)}`}:{},0];
      case'hardBreak':return['br'];
      case'image':return['img',{src:this.linkTargets.normalize(String(node.attrs.src??''))??'',alt:String(node.attrs.alt??''),...(node.attrs.title?{title:String(node.attrs.title)}:{})}];
      case'htmlBlock':return['div',{class:'rich-opaque-chip','contenteditable':'false'},'HTML block'];
      case'htmlInline':return['span',{class:'rich-opaque-chip','contenteditable':'false'},'Inline HTML'];
      case'footnoteRef':return['span',{class:'rich-opaque-chip','contenteditable':'false'},'Footnote reference'];
      case'footnoteDef':return['div',{class:'rich-opaque-chip','contenteditable':'false'},'Footnote definition'];
      case'frontMatter':return['div',{class:'rich-front-matter-hidden','contenteditable':'false','aria-hidden':'true',style:'display:none'},''];
      case'mathInline':return['span',{class:'rich-opaque-chip','contenteditable':'false'},'Inline math'];
      case'mathBlock':return['div',{class:'rich-opaque-chip','contenteditable':'false'},'Math block'];
      case'refLink':return['span',{class:'rich-opaque-chip','contenteditable':'false'},'Reference link'];
      case'rawUnknown':return['span',{class:'rich-opaque-chip','contenteditable':'false'},'Unsupported syntax'];
      default:return[node.isInline?'span':'div',0];
    }
  }

  private markSpec(name:string,attrs:Record<string,unknown>):DOMOutputSpec{
    if(name==='strong')return['strong',0];
    if(name==='em')return['em',0];
    if(name==='strike')return['s',0];
    if(name==='code')return['code',0];
    if(name==='link')return['a',{href:this.linkTargets.normalize(String(attrs.href??''))??'',...(attrs.title?{title:String(attrs.title)}:{})},0];
    return['span',0];
  }
}
