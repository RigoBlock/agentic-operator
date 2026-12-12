import React, { useState } from 'react';

const CHAIN_NAMES = {
  1: 'Ethereum', 8453: 'Base', 42161: 'Arbitrum', 10: 'Optimism',
  137: 'Polygon', 56: 'BNB Chain', 130: 'Unichain', 999: 'HyperEVM',
  11155111: 'Sepolia', 19529: 'Lighter Devnet',
};

function InlineMarkdown({ text }) {
  const tokens = text.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<]+)/g);
  return tokens.map((token, index) => {
    if (token.startsWith('**') && token.endsWith('**')) return <strong key={index}>{token.slice(2, -2)}</strong>;
    const link = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a>;
    if (/^https?:\/\//.test(token)) return <a key={index} href={token} target="_blank" rel="noopener noreferrer">{token}</a>;
    return <React.Fragment key={index}>{token}</React.Fragment>;
  });
}

function MarkdownLine({ line }) {
  return <InlineMarkdown text={line} />;
}

export function MarkdownContent({ text }) {
  const lines = text.split('\n');
  const blocks = [];
  let index = 0;
  let key = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*[-*]\s+/, ''));
        index++;
      }
      blocks.push(<ul key={key++}>{items.map((item, itemIndex) => <li key={itemIndex}><MarkdownLine line={item} /></li>)}</ul>);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*\d+\.\s+/, ''));
        index++;
      }
      blocks.push(<ol key={key++}>{items.map((item, itemIndex) => <li key={itemIndex}><MarkdownLine line={item} /></li>)}</ol>);
      continue;
    }
    if (/^\|.+\|$/.test(line.trim())) {
      const rows = [];
      while (index < lines.length && /^\|.+\|$/.test(lines[index].trim())) {
        const cells = lines[index].trim().slice(1, -1).split('|').map((cell) => cell.trim());
        if (!cells.every((cell) => /^[-:]+$/.test(cell))) rows.push(cells);
        index++;
      }
      blocks.push(
        <div className="markdown-table-wrap" key={key++}>
          <table>
            {rows.length > 0 && <thead><tr>{rows[0].map((cell, cellIndex) => <th key={cellIndex}><MarkdownLine line={cell} /></th>)}</tr></thead>}
            <tbody>{rows.slice(1).map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}><MarkdownLine line={cell} /></td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push(<div className="markdown-heading" key={key++}><MarkdownLine line={heading[2]} /></div>);
      index++;
      continue;
    }
    const paragraph = [line];
    index++;
    while (index < lines.length && lines[index].trim() && !/^\s*([-*]\s+|\d+\.\s+|#|\|)/.test(lines[index])) {
      paragraph.push(lines[index]);
      index++;
    }
    blocks.push(<p key={key++}>{paragraph.map((paragraphLine, lineIndex) => <React.Fragment key={lineIndex}>{lineIndex > 0 && <br />}<MarkdownLine line={paragraphLine} /></React.Fragment>)}</p>);
  }
  return <div className="markdown-body">{blocks}</div>;
}

function formatPct(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return `${number.toFixed(4).replace(/\.?0+$/, '')}%`;
}

function TransactionMetrics({ metrics }) {
  if (!metrics) return null;
  const navImpact = formatPct(metrics.navShield?.navImpactPct);
  const divergence = formatPct(metrics.swapShield?.divergencePct);
  if (!navImpact && !divergence) return null;
  return (
    <div className="tx-metrics">
      {navImpact && <span className="metric-item"><span className="metric-label">NAV impact</span><span className={`metric-value ${navImpact.startsWith('-') ? 'negative' : 'positive'}`}>{navImpact}</span></span>}
      {divergence && <span className="metric-item"><span className="metric-label">Oracle divergence</span><span className={`metric-value ${divergence.startsWith('-') ? 'positive' : 'negative'}`}>{divergence}</span></span>}
    </div>
  );
}

function TransactionProposal({ transaction }) {
  const meta = transaction.swapMeta;
  return (
    <div className="transaction-proposal">
      {meta ? (
        <>
          <div className="trade-pair">
            <span className="trade-amount sell">{meta.sellAmount} {meta.sellToken}</span>
            <span className="trade-arrow">→</span>
            <span className="trade-amount buy">~{meta.buyAmount} {meta.buyToken}</span>
          </div>
          <div className="trade-meta">{[meta.price, meta.dex, CHAIN_NAMES[transaction.chainId] || `Chain ${transaction.chainId}`].filter(Boolean).join(' · ')}</div>
        </>
      ) : (
        <div className="trade-description">
          <div>{transaction.description || 'Transaction'}</div>
          <div className="trade-meta">{CHAIN_NAMES[transaction.chainId] || `Chain ${transaction.chainId}`}</div>
        </div>
      )}
      <TransactionMetrics metrics={transaction.metrics} />
    </div>
  );
}

function executionStatus(result) {
  if (result.confirmed) return { icon: '✓', label: 'Confirmed', className: 'success' };
  if (result.reverted) return { icon: '×', label: 'Reverted', className: 'failed' };
  return { icon: '…', label: 'Submitted', className: 'pending' };
}

export function ExecutionReceipt({ result }) {
  const status = executionStatus(result);
  return (
    <div className={`tx-receipt-card ${status.className}`}>
      <div className="receipt-header"><span className={`receipt-status-icon ${status.className}`}>{status.icon}</span><span>{status.label}</span></div>
      {result.explorerUrl && <a className="receipt-link" href={result.explorerUrl} target="_blank" rel="noopener noreferrer">View transaction{result.txHash ? ` · ${result.txHash.slice(0, 10)}…${result.txHash.slice(-6)}` : ''}</a>}
    </div>
  );
}

export function TurnArtifacts({ metadata, response, onExecute, onCancel, onManual }) {
  const [action, setAction] = useState(null);
  const [error, setError] = useState(null);
  const storedTransactions = response?.transactions?.length
    ? response.transactions
    : response?.transaction ? [response.transaction] : [];
  const transactions = storedTransactions.length ? storedTransactions : metadata?.transactions || [];
  const results = response?.executionResults || (response?.executionResult ? [response.executionResult] : []);
  const hasResults = results.length > 0;
  const run = async (name, callback) => {
    setError(null);
    setAction(name);
    try {
      await callback();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAction(null);
    }
  };
  if (!transactions.length && !hasResults && !response?.cancelled) return null;
  return (
    <section className="turn-artifacts" aria-label="Transaction details">
      {transactions.map((transaction, index) => <TransactionProposal key={`${transaction.to}-${index}`} transaction={transaction} />)}
      {response?.operationId && !response.fallbackToManual && !hasResults && !response.cancelled && (
        <div className="confirm-actions">
          <button className="btn-agent-exec approve" disabled={!!action} onClick={() => run('execute', () => onExecute(response.operationId, transactions[0]?.chainId))}>{action === 'execute' ? 'Executing…' : transactions.length > 1 ? 'Execute all' : 'Execute'}</button>
          <button className="btn-agent-exec reject" disabled={!!action} onClick={() => run('cancel', () => onCancel(response.operationId, transactions[0]?.chainId))}>{action === 'cancel' ? 'Cancelling…' : 'Cancel'}</button>
        </div>
      )}
      {response?.fallbackToManual && <div className="turn-status muted">Agent execution is unavailable. Review and sign the displayed transaction with your wallet.</div>}
      {response && (!response.operationId || response.fallbackToManual) && !hasResults && !response.cancelled && transactions.length > 0 && (
        <div className="confirm-actions">{transactions.map((transaction, index) => (
          <button className="btn-agent-exec approve" key={`${transaction.to}-${index}`} onClick={() => onManual(transaction)}>Review and sign{transactions.length > 1 ? ` ${index + 1}` : ''}</button>
        ))}</div>
      )}
      {response?.cancelled && <div className="turn-status muted">Execution cancelled. The proposed transaction is preserved above.</div>}
      {action === 'execute' && <div className="turn-status">Broadcasting the displayed transaction…</div>}
      {error && <div className="turn-status error" role="alert">{error}</div>}
      {results.map((result, index) => <ExecutionReceipt key={`${result.txHash || 'result'}-${index}`} result={result} />)}
    </section>
  );
}

function ToolActivity({ parts }) {
  const active = parts.some((part) => part.type.startsWith('tool-') && ['input-streaming', 'input-available'].includes(part.state));
  return active ? <div className="turn-status" role="status">Preparing the operation…</div> : null;
}

export function ChatMessage({ message, response, onExecute, onCancel, onManual, onSuggestion }) {
  const metadata = message.metadata?.rigoblock;
  const text = message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('');
  const suggestions = response?.suggestions || metadata?.suggestions || [];
  return (
    <article className={`msg ${message.role}`}>
      {text && <div className="msg-content">{message.role === 'assistant' ? <MarkdownContent text={text} /> : text}</div>}
      {message.role === 'assistant' && <ToolActivity parts={message.parts} />}
      {message.role === 'assistant' && <TurnArtifacts metadata={metadata} response={response} onExecute={onExecute} onCancel={onCancel} onManual={onManual} />}
      {suggestions.length > 0 && (
        <div className="suggestion-chips">{suggestions.map((suggestion) => <button className="suggestion-chip" key={suggestion} onClick={() => onSuggestion(suggestion)}>{suggestion}</button>)}</div>
      )}
    </article>
  );
}

export function SystemMessage({ children, thinking = false }) {
  return <div className={`msg system${thinking ? ' thinking' : ''}`}>{children}</div>;
}
