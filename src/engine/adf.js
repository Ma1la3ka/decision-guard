// Converts Atlassian Document Format (ADF) into plain text.
// Pure function: no Forge or network code.

function walk(n, out) {
  if (!n) return;
  switch (n.type) {
    case 'text':
      out.push(n.text || '');
      return;
    case 'hardBreak':
      out.push('\n');
      return;
    case 'mention':
      out.push((n.attrs && n.attrs.text) || '@user');
      return;
    case 'emoji':
      out.push((n.attrs && (n.attrs.text || n.attrs.shortName)) || '');
      return;
    case 'inlineCard':
      out.push((n.attrs && n.attrs.url) || '');
      return;
    case 'status':
      out.push((n.attrs && n.attrs.text) || '');
      return;
    case 'tableRow': {
      const cells = (n.content || []).map((cell) => {
        const o = [];
        walk(cell, o);
        return o.join(' ').replace(/\s+/g, ' ').trim();
      });
      out.push('| ' + cells.join(' | ') + ' |\n');
      return;
    }
    default:
      break;
  }
  (n.content || []).forEach((c) => walk(c, out));
  if (['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'rule'].includes(n.type)) {
    out.push('\n');
  }
}

function flattenAdf(input) {
  let node = input;
  if (typeof node === 'string') {
    try {
      node = JSON.parse(node);
    } catch (e) {
      return node;
    }
  }
  if (!node || typeof node !== 'object') return '';
  const out = [];
  walk(node, out);
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { flattenAdf };