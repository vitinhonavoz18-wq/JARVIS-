import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui/index.tsx';

/** Uma falha numa tela nunca deixa o app em branco: mostra o que houve e como seguir. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('Falha ao desenhar a tela', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="glass mx-auto my-10 max-w-md rounded-2xl p-6" role="alert">
        <h1 className="font-display text-xl font-semibold">{navigator.onLine ? 'Esta tela encontrou um problema' : 'Tela indisponível sem internet'}</h1>
        <p className="my-4 text-sm text-muted">{navigator.onLine ? 'Seus dados estão salvos. Tente abrir de novo; se continuar, recarregue o aplicativo.' : 'Ela ainda não foi baixada neste aparelho. Conecte-se e tente de novo.'}</p>
        <div className="flex flex-wrap gap-3">
          <Button onClick={() => this.setState({ failed: false })}>Tentar de novo</Button>
          <Button variant="outline" onClick={() => location.reload()}>Recarregar</Button>
        </div>
      </section>
    );
  }
}
