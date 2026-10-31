import {
    ChangeDetectionStrategy, Component, ElementRef, OnDestroy, OnInit, ViewChild, inject, signal,
} from '@angular/core';
import {NgIf} from '@angular/common';
import {FlagsService} from '../services/flags.service';
import {ReactLoaderService, type ReactCheckoutHandle} from '../services/react-loader.service';
import {CheckoutAngularComponent} from '../checkout-angular/checkout-angular.component';
import {api, track, initAnalytics, draftStore, type Draft} from '@market/checkout-core';

@Component({
    selector: 'app-checkout-host',
    standalone: true,
    imports: [NgIf, CheckoutAngularComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <section class="checkout-host">
            <div *ngIf="loading()" class="checkout-loading">Загружаем оформление…</div>
            <app-checkout-angular *ngIf="renderAngular()" [draft]="draft()" (draftChange)="onDraftChange($event)"/>
            <div #reactRoot [hidden]="!renderReact()"></div>
        </section>
    `,
    styles: [`
        .checkout-host {
            display: block;
        }

        .checkout-loading {
            padding: 24px;
            text-align: center;
        }
    `],
})
export class CheckoutHostComponent implements OnInit, OnDestroy {
    private readonly flags = inject(FlagsService);
    private readonly loader = inject(ReactLoaderService);

    @ViewChild('reactRoot', { static: true }) reactRoot?: ElementRef<HTMLElement>;

    readonly loading = signal(true);
    readonly renderAngular = signal(false);
    readonly renderReact = signal(false);
    readonly draft = signal<Draft | null>(null);

    private handle: ReactCheckoutHandle | null = null;

    private fallbackToAngular(reason: string, userId: string) {
        track('checkout_error', { reason });
        initAnalytics('angular', userId);
        this.handle?.unmount();
        this.handle = null;
        this.renderReact.set(false);
        this.renderAngular.set(true);
        this.loading.set(false);
    }

    async ngOnInit() {
        const userId = new URLSearchParams(location.search).get('user') ?? 'user-123';
        await this.flags.init(userId);
        initAnalytics(this.flags.variant(), userId);

        const local = draftStore.loadLocal();
        const remote = local ? await draftStore.loadRemote(local.draftId) : null;
        let initial = draftStore.pickLatest(local, remote);
        if (!initial) {
            initial = {
                draftId: crypto.randomUUID(),
                userId: userId,
                items: [
                    {id: 'p1', title: 'Наушники', price: 1500, qty: 1},
                ],
                address: null,
                deliveryMethod: null,
                promoCode: null,
                updatedAt: Date.now(),
            };
            draftStore.saveLocal(initial);
        }
        this.draft.set(initial);

        const variant = this.flags.variant();
        track('checkout_rendered', {variant, render_ms: performance.now()});

        if (variant === 'react') {
            await this.mountReact(userId);
        } else {
            this.renderAngular.set(true);
            this.loading.set(false);
        }
    }

    onDraftChange(d: Draft) {
        this.draft.set(d);
        draftStore.saveLocal(d);
        api.saveDraft(d, `${d.draftId}-${d.updatedAt}`).catch(() => {
        });
    }

    private async mountReact(userId: string) {
        let reason = 'chunk_load_failed';
        try {
            const mod = await this.loader.load();
            reason = 'mount_failed';

            const el = this.reactRoot?.nativeElement;
            if (!el) throw new Error('React root not found');

            this.handle = mod.mount(el, {
                userId,
                draft: this.draft(),
                onDraftChange: (d: Draft) => this.onDraftChange(d),
                onError: () => setTimeout(() => this.fallbackToAngular('render_failed', userId)),
            });
            this.renderReact.set(true);
            this.loading.set(false);
        } catch (e) {
            console.error('[checkout] react mount failed, falling back to angular', e);
            this.fallbackToAngular(reason, userId);
        }
    }

    ngOnDestroy() {
        // TODO(студент): проверить, что unmount реально очищает обработчики/таймеры
        this.handle?.unmount();
        this.handle = null;
    }
}