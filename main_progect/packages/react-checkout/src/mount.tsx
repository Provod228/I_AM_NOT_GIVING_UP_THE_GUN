import styles from './styles.css?inline';
import { createRoot, type Root } from 'react-dom/client';
import { CheckoutApp } from './CheckoutApp';
import { initAnalytics, type Draft } from '@market/checkout-core';

export interface MountProps {
    userId: string;
    draft: Draft | null;
    onDraftChange: (d: Draft) => void;
}
export interface Handle { unmount: () => void; }

export function mount(el: HTMLElement, props: MountProps): Handle {
    initAnalytics('react', props.userId);
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = styles;

    const container = document.createElement('div');
    shadow.replaceChildren(style, container);

    const root: Root = createRoot(container);
    root.render(<CheckoutApp {...props} />);

    return {
        unmount() {
            root.unmount();
            shadow.replaceChildren();
        },
    };
}