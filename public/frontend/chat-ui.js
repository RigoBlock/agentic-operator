import { chatEl, inputEl, escapeHtml } from './state.js';

function linkifyUrls(text) {
  return text.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}

function renderRichContent(text) {
  let html = '';
  let inTable = false;
  let header = true;
  for (const line of text.split('\n')) {
    if (/^\|(.+)\|$/.test(line.trim())) {
      const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim());
      if (cells.every((cell) => /^[-:]+$/.test(cell))) continue;
      if (!inTable) {
        html += '<table>';
        inTable = true;
        header = true;
      }
      const tag = header ? 'th' : 'td';
      html += `<tr>${cells.map((cell) => `<${tag}>${linkifyUrls(escapeHtml(cell))}</${tag}>`).join('')}</tr>`;
      header = false;
      continue;
    }
    if (inTable) {
      html += '</table>';
      inTable = false;
    }
    const links = [];
    const escaped = escapeHtml(line.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (_, label, url) => {
      links.push(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`);
      return `__LINK_${links.length - 1}__`;
    }));
    html += linkifyUrls(escaped).replace(/__LINK_(\d+)__/g, (_, index) => links[index]) + '\n';
  }
  return html + (inTable ? '</table>' : '');
}

function appendMessage(role, content, extras = {}, isRestore = false) {
  document.getElementById('welcome-panel')?.style.setProperty('display', 'none');
  document.getElementById('pool-onboarding')?.style.setProperty('display', 'none');
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  if (content) {
    const body = document.createElement('div');
    body.className = 'msg-content';
    if (role === 'assistant') body.innerHTML = renderRichContent(content);
    else body.textContent = content;
    div.appendChild(body);
  }
  if (!isRestore && extras.suggestions?.length) {
    const chips = document.createElement('div');
    chips.className = 'suggestion-chips';
    for (const label of extras.suggestions) {
      const chip = document.createElement('button');
      chip.className = 'suggestion-chip';
      chip.textContent = label;
      chip.onclick = () => {
        inputEl.value = label;
        window.sendMessage();
      };
      chips.appendChild(chip);
    }
    div.appendChild(chips);
  }
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

export { appendMessage, renderRichContent };
