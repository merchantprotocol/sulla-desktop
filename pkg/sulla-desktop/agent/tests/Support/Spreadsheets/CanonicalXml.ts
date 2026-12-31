// SPDX-License-Identifier: GPL-2.0-or-later
import { SaxesParser } from 'saxes';

export interface XmlElement {
  /** `{namespaceUri}localName` */
  name:       string;
  local:      string;
  attributes: Map<string, string>;
  children:   (XmlElement | string)[];
}

const MARKUP_COMPATIBILITY = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

/** Namespace-aware XML model: ignores attribute order, prefixes, declarations and indentation. */
export class CanonicalXml {
  parse(content: Buffer): XmlElement {
    const parser = new SaxesParser({ xmlns: true });
    const stack: XmlElement[] = [];
    let root: XmlElement | undefined;
    const text = (value: string) => stack[stack.length - 1]?.children.push(value);

    parser.on('opentag', (tag) => {
      const element: XmlElement = {
        name: `{${ tag.uri }}${ tag.local }`, local: tag.local, attributes: new Map(), children: [],
      };

      for (const attribute of Object.values(tag.attributes)) {
        if (attribute.prefix === 'xmlns' || attribute.name === 'xmlns') continue;
        // mc:Ignorable lists prefixes, so compare the namespaces they stand for.
        const value = attribute.uri === MARKUP_COMPATIBILITY
          ? attribute.value.split(/\s+/).map(prefix => parser.resolve(prefix) ?? prefix).sort().join(' ')
          : attribute.value;

        element.attributes.set(`{${ attribute.uri }}${ attribute.local }`, value);
      }
      stack[stack.length - 1]?.children.push(element);
      root ??= element;
      stack.push(element);
    });
    parser.on('closetag', () => {
      const element = stack.pop()!;

      // Whitespace between child elements is indentation; inside a leaf it is data.
      if (element.children.some(child => typeof child !== 'string')) {
        element.children = element.children.filter(child => typeof child !== 'string' || child.trim() !== '');
      } else {
        element.children = element.children.length ? [element.children.join('')] : [];
      }
    });
    parser.on('text', text);
    parser.on('cdata', text);
    parser.write(content.toString('utf8').replace(/^\uFEFF/, '')).close();
    if (!root) throw new Error('XML part has no root element');

    return root;
  }

  serialize(node: XmlElement | string): string {
    if (typeof node === 'string') return JSON.stringify(node);
    const attributes = [...node.attributes].sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => ` ${ k }=${ JSON.stringify(v) }`).join('');

    return `<${ node.name }${ attributes }>${ node.children.map(child => this.serialize(child)).join('') }</>`;
  }

  elements(node: XmlElement, local?: string): XmlElement[] {
    return node.children.filter((child): child is XmlElement => typeof child !== 'string' && (!local || child.local === local));
  }

  textOf(node: XmlElement): string {
    return node.children.map(child => typeof child === 'string' ? child : this.textOf(child)).join('');
  }
}
