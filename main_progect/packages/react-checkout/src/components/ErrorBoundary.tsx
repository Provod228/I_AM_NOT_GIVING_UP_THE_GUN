import { Component, type ReactNode } from 'react';

interface Props {
    onError: () => void;
    children: ReactNode;
}

export class ErrorBoundary extends Component<Props, { failed: boolean }> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    componentDidCatch(error: Error) {
        console.error('[checkout] react render failed', error);
        this.props.onError();
    }

    render() {
        return this.state.failed ? null : this.props.children;
    }
}