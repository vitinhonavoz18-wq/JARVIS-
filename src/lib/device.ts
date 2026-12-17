import { Capacitor } from '@capacitor/core';

interface BatteryStatus {
  level: number;
  charging: boolean;
}

interface DeviceNavigator extends Navigator {
  getBattery?: () => Promise<BatteryStatus>;
  connection?: { type?: string };
}

export async function readDevice() {
  const browser = navigator as DeviceNavigator;
  const [battery, storage] = await Promise.all([
    browser.getBattery?.().catch(() => null),
    browser.storage?.estimate?.().catch(() => null),
  ]);
  const platform = Capacitor.getPlatform();
  const capacity = storage?.quota;
  const usage = storage?.usage;

  return {
    environment: platform === 'android' ? 'Capacitor no Android' : platform === 'ios' ? 'Capacitor no iOS' : 'Web / PWA',
    connection: !browser.onLine ? 'Offline' : browser.connection?.type === 'wifi' ? 'Wi-Fi informado pelo navegador' : 'Rede detectada pelo navegador',
    battery: battery ? `${Math.round(battery.level * 100)}%${battery.charging ? ' · carregando' : ''}` : 'Indisponível nesta plataforma',
    storage: capacity != null && usage != null
      ? `~${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 }).format(Math.max(0, capacity - usage) / (1024 * 1024))} MiB disponíveis para este app`
      : 'Estimativa indisponível',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function deviceCommand(text: string) {
  const normalized = text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()
    .replace(/^jarvis[ ,]+/, '').replace(/[?.!]+$/, '');
  return /^(como esta (o |meu )?(celular|dispositivo)|status (do|de) (celular|dispositivo)|quanto (eu )?tenho de bateria|qual (e )?o nivel (da|de) bateria)$/.test(normalized);
}
