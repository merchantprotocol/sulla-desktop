// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface FilesAppClientShimBootstrapInput {
  nonce:        string;
  sessionId:    string;
  appName:      string;
  rootFolder:   string;
  activePage:   string;
  allowedPages: string[];
  filesEnabled: boolean;
  chatEnabled:  boolean;
  agentId:      string | null;
}

const VALID_PREVIEW_TOKEN_RE = /^[A-Za-z0-9-]+$/;

/**
 * Generates strict per-token Content-Security-Policy headers and the frozen
 * `window.sullaApp` MessageChannel client shim injected into approved Files App
 * HTML entry/page documents.
 */
export class FilesAppClientShim {
  buildCspHeader(token: string): string {
    if (typeof token !== 'string' || !VALID_PREVIEW_TOKEN_RE.test(token)) {
      throw new Error('Invalid preview token for Files App CSP header');
    }

    const origin = `sulla-files-preview://${ token }`;

    return [
      "default-src 'none'",
      `script-src 'unsafe-inline' ${ origin }`,
      `style-src 'unsafe-inline' ${ origin }`,
      `img-src ${ origin } data: blob:`,
      `font-src ${ origin } data:`,
      "connect-src 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      'frame-ancestors app:',
    ].join('; ');
  }

  buildBootstrapScript(input: FilesAppClientShimBootstrapInput): string {
    const config = this.safeJson({
      nonce:        input.nonce,
      sessionId:    input.sessionId,
      appName:      input.appName,
      rootFolder:   input.rootFolder,
      activePage:   input.activePage,
      allowedPages: Array.isArray(input.allowedPages) ? input.allowedPages.slice() : [],
      filesEnabled: Boolean(input.filesEnabled),
      chatEnabled:  Boolean(input.chatEnabled),
      agentId:      input.agentId ?? null,
    });

    const body = `(function(){` +
      `'use strict';` +
      `var cfg=${ config };` +
      `var nonce=cfg.nonce;` +
      `var sessionId=cfg.sessionId;` +
      `var bootstrapMeta=Object.freeze({` +
      `sessionId:cfg.sessionId,` +
      `appName:cfg.appName,` +
      `rootFolder:cfg.rootFolder,` +
      `activePage:cfg.activePage,` +
      `allowedPages:Object.freeze(cfg.allowedPages.slice()),` +
      `filesEnabled:cfg.filesEnabled,` +
      `chatEnabled:cfg.chatEnabled,` +
      `agentId:cfg.agentId` +
      `});` +
      `cfg=null;` +
      `var port=null;` +
      `var revoked=false;` +
      `var reqSeq=0;` +
      `var pending=Object.create(null);` +
      `var queue=[];` +
      `var timers=[];` +
      `var fileWatchListeners=new Set();` +
      `var fileWatchActive=false;` +
      `var chatEventListeners=new Set();` +
      `var revokedListeners=new Set();` +
      `function makeError(code,message,extra){` +
      `var err=new Error(typeof message==='string'&&message?message:'Files App request failed');` +
      `err.code=typeof code==='string'&&code?code:'INTERNAL_ERROR';` +
      `if(extra&&Object.prototype.hasOwnProperty.call(extra,'currentVersionId')){err.currentVersionId=extra.currentVersionId;}` +
      `if(extra&&Object.prototype.hasOwnProperty.call(extra,'retryAfterMs')){err.retryAfterMs=extra.retryAfterMs;}` +
      `return err;` +
      `}` +
      `function clearTimers(){` +
      `while(timers.length){try{clearTimeout(timers.pop());}catch(_){}}` +
      `}` +
      `function failAllPending(reason){` +
      `var msg=reason?'Files App session revoked ('+reason+')':'Files App session expired';` +
      `while(queue.length){` +
      `var queued=queue.shift();` +
      `var entry=pending[queued.id];` +
      `if(entry){delete pending[queued.id];entry.reject(makeError('SESSION_EXPIRED',msg));}` +
      `}` +
      `var ids=Object.keys(pending);` +
      `for(var i=0;i<ids.length;i++){` +
      `var p=pending[ids[i]];` +
      `delete pending[ids[i]];` +
      `if(p){p.reject(makeError('SESSION_EXPIRED',msg));}` +
      `}` +
      `}` +
      `function notifyListeners(set,payload){` +
      `var list=Array.from(set);` +
      `for(var i=0;i<list.length;i++){` +
      `try{list[i](payload);}catch(_){}` +
      `}` +
      `}` +
      `function onPortMessage(event){` +
      `var msg=event&&event.data;` +
      `if(!msg||typeof msg!=='object'){return;}` +
      `if(typeof msg.id==='string'&&msg.result&&typeof msg.result==='object'){` +
      `var entry=pending[msg.id];` +
      `if(!entry){return;}` +
      `delete pending[msg.id];` +
      `if(msg.result.ok===true){entry.resolve(msg.result.data);}` +
      `else{entry.reject(makeError(msg.result.code,msg.result.error,msg.result));}` +
      `return;` +
      `}` +
      `if(typeof msg.event==='string'){` +
      `if(msg.event==='file-changed'){notifyListeners(fileWatchListeners,msg.payload);return;}` +
      `if(msg.event==='chat-event'){notifyListeners(chatEventListeners,msg.payload);return;}` +
      `if(msg.event==='session-revoked'){` +
      `revoked=true;` +
      `nonce=null;` +
      `clearTimers();` +
      `if(port){try{port.close();}catch(_){}port=null;}` +
      `failAllPending(msg.payload&&msg.payload.reason);` +
      `notifyListeners(revokedListeners,msg.payload);` +
      `}` +
      `}` +
      `}` +
      `function sendHello(){` +
      `if(port||revoked||!nonce){return;}` +
      `try{window.parent.postMessage({type:'sulla-app-hello',nonce:nonce,sessionId:sessionId},'*');}catch(_){}` +
      `}` +
      `function onWindowMessage(event){` +
      `if(!event||event.source!==window.parent||!event.data||typeof event.data!=='object'){return;}` +
      `if(port||revoked||!nonce){return;}` +
      `var data=event.data;` +
      `if(data.type==='sulla-app-ping'&&data.nonce===nonce){sendHello();return;}` +
      `if(data.type==='sulla-app-port'&&data.nonce===nonce&&(!data.sessionId||data.sessionId===sessionId)&&event.ports&&event.ports[0]){` +
      `port=event.ports[0];` +
      `clearTimers();` +
      `nonce=null;` +
      `window.removeEventListener('message',onWindowMessage);` +
      `port.onmessage=onPortMessage;` +
      `if(typeof port.start==='function'){port.start();}` +
      `while(queue.length){` +
      `var next=queue.shift();` +
      `try{port.postMessage(next);}catch(err){` +
      `var p=pending[next.id];` +
      `if(p){delete pending[next.id];p.reject(makeError('INTERNAL_ERROR',err&&err.message?err.message:'Failed to send bridge message'));}` +
      `}` +
      `}` +
      `}` +
      `}` +
      `function request(method,params){` +
      `if(revoked){return Promise.reject(makeError('SESSION_EXPIRED','Files App session has been revoked'));}` +
      `return new Promise(function(resolve,reject){` +
      `var id='req_'+(++reqSeq);` +
      `var payload={id:id,method:method,params:params||{}};` +
      `pending[id]={resolve:resolve,reject:reject};` +
      `if(port){` +
      `try{port.postMessage(payload);}catch(err){` +
      `delete pending[id];` +
      `reject(makeError('INTERNAL_ERROR',err&&err.message?err.message:'Failed to send bridge message'));` +
      `}` +
      `}else{queue.push(payload);}` +
      `});` +
      `}` +
      `function assertListener(fn,name){` +
      `if(typeof fn!=='function'){throw new TypeError(name+' listener must be a function');}` +
      `}` +
      `var filesApi=Object.freeze({` +
      `read:function(path){return request('files.read',{path:path});},` +
      `write:function(path,content,options){` +
      `var expectedVersionId=options&&typeof options==='object'&&typeof options.expectedVersionId==='string'?options.expectedVersionId:null;` +
      `return request('files.write',{path:path,content:content,expectedVersionId:expectedVersionId});` +
      `},` +
      `list:function(subpath){return request('files.list',subpath===undefined?{}:{subpath:subpath});},` +
      `watch:function(listener){` +
      `assertListener(listener,'files.watch');` +
      `fileWatchListeners.add(listener);` +
      `if(!fileWatchActive&&!revoked){` +
      `fileWatchActive=true;` +
      `request('files.watch.start',{}).catch(function(){if(fileWatchListeners.size===0){fileWatchActive=false;}});` +
      `}` +
      `return function(){` +
      `if(!fileWatchListeners.delete(listener)){return;}` +
      `if(fileWatchListeners.size===0&&fileWatchActive){` +
      `fileWatchActive=false;` +
      `if(!revoked){request('files.watch.stop',{}).catch(function(){});}` +
      `}` +
      `};` +
      `}` +
      `});` +
      `var chatApi=Object.freeze({` +
      `send:function(threadKey,text,context){` +
      `var params={threadKey:threadKey,text:text};` +
      `if(context!==undefined){params.context=context;}` +
      `return request('chat.send',params);` +
      `},` +
      `stop:function(threadKey){return request('chat.stop',{threadKey:threadKey});},` +
      `history:function(threadKey,limit){` +
      `var params={threadKey:threadKey};` +
      `if(limit!==undefined){params.limit=limit;}` +
      `return request('chat.history',params);` +
      `},` +
      `onEvent:function(listener){` +
      `assertListener(listener,'chat.onEvent');` +
      `chatEventListeners.add(listener);` +
      `return function(){chatEventListeners.delete(listener);};` +
      `}` +
      `});` +
      `var sullaAppApi=Object.freeze({` +
      `info:function(){return request('app.info',{}).then(function(data){return data!==undefined?data:bootstrapMeta;});},` +
      `navigate:function(page){return request('app.navigate',{page:page});},` +
      `files:filesApi,` +
      `chat:chatApi,` +
      `onRevoked:function(listener){` +
      `assertListener(listener,'onRevoked');` +
      `revokedListeners.add(listener);` +
      `return function(){revokedListeners.delete(listener);};` +
      `}` +
      `});` +
      `Object.defineProperty(window,'sullaApp',{value:sullaAppApi,writable:false,configurable:false,enumerable:true});` +
      `window.addEventListener('message',onWindowMessage);` +
      `sendHello();` +
      `[50,150,400].forEach(function(delay){` +
      `var id=setTimeout(function(){sendHello();},delay);` +
      `timers.push(id);` +
      `});` +
      `})();`;

    return `<script>${ body }</script>`;
  }

  private safeJson(value: unknown): string {
    return JSON.stringify(value)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }
}
