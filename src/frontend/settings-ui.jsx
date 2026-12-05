import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button, Input, KumoPortalProvider, Select, Switch } from '@cloudflare/kumo';
import {
  AI_MODELS, getAiSettings, getInferenceDailyLimit,
  onAiProviderChange, onInferenceLimitChange, onNavShieldThresholdChange,
  onSlippageChange, onSwapShieldToleranceChange, onSyncToleranceChange,
  resetNavShieldThreshold, resetSwapShieldTolerance, toggleNavShieldThreshold,
  setAiSetting, toggleTestnet,
} from '/frontend/settings.js';

function NetworkSwitch() {
  const [testnet, setTestnet] = useState(() => localStorage.getItem('rigoblock_testnet') === 'true');
  useEffect(() => {
    const update = (event) => setTestnet(event.detail);
    window.addEventListener('rigoblock:testnet', update);
    return () => window.removeEventListener('rigoblock:testnet', update);
  }, []);
  return <Switch
    id="testnet-toggle"
    label={testnet ? 'Testnet' : 'Mainnet'}
    checked={testnet}
    onCheckedChange={(checked) => {
      setTestnet(checked);
      toggleTestnet(checked);
    }}
  />;
}

function AiSettings() {
  const [provider, setProvider] = useState(() => getAiSettings().provider);
  const [providerOpen, setProviderOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [model, setModel] = useState(() => getAiSettings().model);
  const models = AI_MODELS[provider] || [];
  return <>
    <Select
      id="ai-provider"
      label="Provider"
      value={provider}
      open={providerOpen}
      onOpenChange={setProviderOpen}
      renderValue={(value) => ({
        server: 'Kimi K3.1 Pro Highspeed',
        openrouter: 'OpenRouter',
        anthropic: 'Anthropic',
        openai: 'OpenAI',
      })[value]}
      onValueChange={(value) => {
        setProviderOpen(false);
        setProvider(value);
        onAiProviderChange(value);
        setModel(getAiSettings().model);
      }}
    >
      <Select.Option value="server">Kimi K3.1 Pro Highspeed</Select.Option>
      <Select.Option value="openrouter">OpenRouter</Select.Option>
      <Select.Option value="anthropic">Anthropic</Select.Option>
      <Select.Option value="openai">OpenAI</Select.Option>
    </Select>
    {provider !== 'server' && <>
      <div id="ai-key-row">
        <Input
          id="ai-api-key"
          label="API Key"
          type="password"
          defaultValue={getAiSettings().apiKey}
          onChange={(event) => setAiSetting('apiKey', event.currentTarget.value)}
        />
      </div>
      <div id="ai-model-row">
        <Select id="ai-model" label="Model" value={model} open={modelOpen} onOpenChange={setModelOpen} renderValue={(value) => models.find((item) => item.id === value)?.name || value} onValueChange={(value) => {
          setModelOpen(false);
          setModel(value);
          setAiSetting('model', value);
        }}>
          {models.map((item) => <Select.Option key={item.id} value={item.id}>{item.name}</Select.Option>)}
        </Select>
      </div>
    </>}
    {provider === 'server' && <div className="inference-limit-field">
      <Input
      id="inference-daily-limit"
      label="Rolling 24-hour inference limit (USDC)"
      type="number"
      min="0"
      max="10000"
      step="0.01"
      defaultValue={getInferenceDailyLimit()}
      onChange={onInferenceLimitChange}
      />
    </div>}
  </>;
}

function TradingInput({ id, label, tooltip, value, onChange, min, max, step }) {
  return <Input
    id={id}
    label={label}
    labelTooltip={tooltip}
    type="number"
    defaultValue={value}
    min={min}
    max={max}
    step={step}
    onChange={onChange}
  />;
}

function TradingSettings() {
  return <>
    <TradingInput id="slippage-input" label="Slippage" tooltip="Maximum price movement accepted between quote and execution. Range: 0.1% – 5%." value={1} min="0.1" max="5" step="0.1" onChange={onSlippageChange} />
    <TradingInput id="sync-tolerance" label="Sync (%)" tooltip="Maximum source-chain unit-price drop allowed for a NAV sync with an explicit amount." value={1} min="0.1" max="100" step="0.1" onChange={onSyncToleranceChange} />
    <div>
      <TradingInput id="swap-shield-tolerance" label="Swap Shield" tooltip="Maximum divergence from the on-chain oracle price in either direction." value={5} min="0.5" max="50" step="0.5" onChange={onSwapShieldToleranceChange} />
      <Button id="swap-shield-reset" variant="ghost" size="sm" onClick={resetSwapShieldTolerance} style={{ display: 'none' }}>Reset</Button>
    </div>
    <div style={{ position: 'relative' }}>
      <TradingInput id="nav-shield-threshold" label="NAV Shield" tooltip="Maximum allowed vault unit-price drop per trade." value={10} min="1" max="100" step="1" onChange={onNavShieldThresholdChange} />
      <div style={{ position: 'absolute', top: 0, right: 0, display: 'flex' }}>
        <Button id="nav-shield-reset" variant="ghost" size="sm" onClick={resetNavShieldThreshold} style={{ display: 'none' }}>Reset</Button>
        <Button id="nav-shield-disable" variant="ghost" size="sm" onClick={toggleNavShieldThreshold} aria-label="Disable NAV Shield for 10 minutes">×</Button>
      </div>
    </div>
  </>;
}

function SettingsPortal({ children }) {
  useEffect(() => {
    window.dispatchEvent(new Event('rigoblock:settings-ready'));
  }, []);
  return <KumoPortalProvider container={document.getElementById('settings-modal')}>{children}</KumoPortalProvider>;
}

createRoot(document.getElementById('network-switch-root')).render(<SettingsPortal><NetworkSwitch /></SettingsPortal>);
createRoot(document.getElementById('ai-settings-root')).render(<SettingsPortal><AiSettings /></SettingsPortal>);
createRoot(document.getElementById('trading-settings-root')).render(<SettingsPortal><TradingSettings /></SettingsPortal>);
