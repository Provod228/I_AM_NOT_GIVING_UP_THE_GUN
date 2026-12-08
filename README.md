# Глава 1. Миграция «Оформления заказа» с Angular на React под трафиком

## 1. Анализ текущего состояния

Первоначальная реализация оформления заказа была разработана с использованием Angular.
В рамках проекта поставлена задача постепенного переноса функциональности оформления
заказа на React с сохранением работоспособности существующего приложения.

Структура проекта (npm workspaces):

| Пакет | Назначение |
|---|---|
| `packages/core` (`@market/checkout-core`) | общая логика без фреймворка: типы, расчёт цены, валидация адреса, флаги, аналитика, работа с API и черновиком |
| `packages/angular-shell` | Angular-оболочка и старая Angular-версия checkout |
| `packages/react-checkout` | новая React-версия, собирается в один файл `react-checkout.js` |
| `mock-server` | Express-сервер: флаги, черновики, заказы, аналитика |

Обе версии используют одно ядро (R5): `calcGrandTotal` для итога и `validateAddress` для проверки адреса. Поэтому на одинаковых данных они ведут себя одинаково, и A/B-сравнение честное.

## 2. Варианты решения

| Вопрос | Варианты | Выбрано |
|---|---|---|
| Как встроить React | Module Federation или ручной `mount/unmount` | ручной `mount/unmount` |
| Откуда брать React | importmap с отдельным React или React внутри бандла | React внутри бандла |
| Как изолировать стили | префикс `.react-checkout` или Shadow DOM | Shadow DOM |

**Ручной `mount/unmount`.** Контракт простой: `mount(el, props)` возвращает объект с `unmount()`. Module Federation потребовал бы одинаковых сборщиков и общей настройки у двух приложений. Для одного встраиваемого экрана это лишняя сложность.

**React внутри бандла.** Для варианта с importmap нужна ESM-сборка React, а пакет React 18 её не содержит. Бандл весит около 209 kB (55 kB в gzip), но загружается через `import()` только при варианте `react`. Начальный бандл оболочки (258 kB, 73 kB при передаче) от этого не растёт (N2). Минус варианта: у React своя копия ядра, поэтому `mount` сам вызывает `initAnalytics('react', userId)`, иначе события теряли бы `variant`.

**Shadow DOM.** Он изолирует стили в обе стороны: стили React не попадают в оболочку, а общие стили оболочки не ломают React (R1). Префикс защищает только в одну сторону. CSS подключается в бандл строкой (`styles.css?inline`) и кладётся в `<style>` внутри Shadow DOM.

## 3. Выбранный подход

```
/api/flags → resolveVariant(userId) → angular или react
                                          │
          react: import('/react-checkout/react-checkout.js') → mount(el, props)
                                          │
черновик: onDraftChange → localStorage + PUT /api/drafts/:id (обе версии)
```

- **Флаги (R2).** `checkout`: `angular`, `react` или `split` с `reactPercent`. Пользователь попадает в группу по стабильному хэшу FNV-1a от `userId`, поэтому всегда видит одну и ту же версию.
- **Fallback (R3).** При сбое загрузки бандла пишется `react_chunk_load_error` и `checkout_error` с `reason: chunk_load_failed`. При ошибке монтирования причина `mount_failed`. При падении во время отрисовки Error Boundary сообщает оболочке, и причина `render_failed`. Во всех случаях показывается Angular-версия.
- **Черновик (R4).** Черновик хранится в оболочке, а не внутри версии. Каждое изменение сохраняется локально и на сервере. При загрузке локальная и серверная копии склеиваются по `updatedAt`. Поэтому при смене версии, сбое или откате данные не теряются.
- **Аналитика (R6).** Обе версии отправляют `checkout_rendered`, `checkout_step_completed`, `checkout_converted` и `checkout_error` через одну функцию `track`, которая сама добавляет `variant` и `userId`.
- **Идемпотентность (R7).** Ключ заказа строится из черновика: `order-{draftId}-{updatedAt}`. Повтор того же заказа, даже из другой версии, возвращает тот же `orderId`. Кнопка блокируется на время отправки и после успеха.
- **Kill switch (R2, R8).** Оболочка перечитывает флаги каждые 15 секунд. При `killSwitch: true` React размонтируется и показывается Angular без перезагрузки страницы, а в аналитику уходит `checkout_kill_switch`. Обратный переход на React происходит только при следующей загрузке страницы, чтобы форма не менялась под рукой у покупателя. При уходе со страницы таймер останавливается, а `unmount` очищает Shadow DOM.

## 4. Риски

| Риск | Что сделано |
|---|---|
| React-бандл не загрузился | fallback на Angular, событие `react_chunk_load_error` |
| React упал во время работы | Error Boundary, переход на Angular, `render_failed` |
| Потеря черновика при смене версии | черновик хранится в оболочке и на сервере |
| Двойной заказ при повторе | стабильный `Idempotency-Key`, блокировка кнопки |
| Конфликт стилей | Shadow DOM |
| Сервер флагов недоступен | при ошибке kill switch не срабатывает, текущая версия остаётся |

Известные ограничения учебной версии:

- `userId` берётся из параметра `?user=` вместо авторизации. Это нужно только для демонстрации разбиения.
- `render_ms` сейчас считается от начала загрузки страницы, а замер делается ещё до показа версии. Поэтому сравнивать по нему версии можно только приблизительно.
- При повторе уже оформленного заказа `checkout_converted` отправляется ещё раз. В отчёте конверсию нужно считать по уникальным `orderId`.
- Автоматических тестов нет.

## 5. План выката и отката

Каждый этап зафиксирован отдельным коммитом с новым значением `reactPercent` в `mock-server/server.ts`:

| Этап | Коммит | Проверка перед следующим этапом |
|---|---|---|
| 1% | «Выкат React: 1%» | заказ на React проходит, нет новых `checkout_error` |
| 10% | «Выкат React: 10%» | то же, сравнение конверсии и ошибок по `variant` |
| 50% | «Выкат React: 50%» | то же |
| 100% | «Выкат React: 100%» | Angular остаётся для отката |

Без деплоя процент меняется командой:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/flags -ContentType 'application/json' -Body '{"checkout":"split","reactPercent":10}'
```

**Критерии остановки.** Выкат останавливается и откатывается, если ошибки checkout в React-группе выросли больше чем на 0,5 п.п. или конверсия упала больше чем на 1 п.п. по сравнению с Angular. Решение принимает дежурный разработчик по данным `/api/analytics`.

**Откат.** Kill switch включается одной командой:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/flags -ContentType 'application/json' -Body '{"killSwitch":true}'
```

Открытые страницы переключаются на Angular в течение 15 секунд, новые сразу получают Angular. Черновики сохраняются, потому что хранятся в оболочке и на сервере.

## 6. Запуск

1) Установка зависимостей
```bush
npm install
```
2) Сборка React-приложения
```
npm run build:react
```
В результате сборки формируется файл react-checkout.js, который размещается в директории angular-shell/public/react-checkout/.

3) Запуск тестового сервера в первом терминале
```bush
npm run dev:mock
```
4) Запуск Angular-приложения во втором терминале
```
npm run dev:angular
```

Страница: `http://localhost:4200/checkout?user=user-1`. События аналитики: `http://localhost:4000/api/analytics`.


# Глава 2. Структура и реализация проекта

## Часть 2.0. Файловая структура проекта



```
I_AM_NOT_GIVING_UP_THE_GUN/
├── ТЗЭ [GoqyLi].md
└── main_progect/
    ├── README.md
    ├── package.json                  # npm workspaces и команды запуска
    ├── package-lock.json
    ├── tsconfig.base.json
    ├── mock-server/
    │   ├── package.json
    │   └── server.ts                 # API флагов, черновиков, заказов и аналитики
    └── packages/
        ├── angular-shell/             # Оболочка приложения и Angular-версия
        │   ├── package.json
        │   ├── angular.json
        │   ├── proxy.conf.json        # Проксирует /api на mock-server
        │   ├── tsconfig.json
        │   ├── tsconfig.app.json
        │   └── src/
        │       ├── main.ts           # Запуск Angular
        │       ├── index.html
        │       ├── styles.css
        │       └── app/
        │           ├── app.component.ts
        │           ├── app.config.ts
        │           ├── app.routes.ts  # Маршрут /checkout
        │           ├── shell/
        │           │   ├── header.component.ts
        │           │   └── footer.component.ts
        │           ├── checkout-host/
        │           │   └── checkout-host.component.ts    # Выбор версии и черновик
        │           ├── checkout-angular/
        │           │   └── checkout-angular.component.ts # Форма на Angular
        │           └── services/
        │               ├── flags.service.ts
        │               └── react-loader.service.ts
        ├── react-checkout/           # React-версия оформления
        │   ├── package.json
        │   ├── index.html
        │   ├── tsconfig.json
        │   ├── vite.config.ts        # Собирает бандл в angular-shell/public
        │   └── src/
        │       ├── mount.tsx         # Подключение и отключение React
        │       ├── CheckoutApp.tsx   # Управление шагами оформления
        │       ├── styles.css
        │       └── components/
        │           ├── CartStep.tsx
        │           ├── AddressStep.tsx
        │           ├── PaymentStep.tsx
        │           └── ErrorBoundary.tsx
        └── core/                     # Общий код для обеих версий
            ├── package.json
            ├── tsconfig.json
            └── src/
                ├── index.ts          # Экспорты пакета
                ├── types.ts
                ├── flags.ts          # Загрузка флагов и выбор версии
                ├── draftStore.ts     # Хранение черновика
                ├── pricing.ts        # Расчёт стоимости
                ├── validation.ts     # Проверка адреса
                ├── api.ts            # Запросы для черновиков и заказов
                └── analytics.ts      # Отправка событий
```

## Часть 2.1. Реализация тестового сервера и API.

Для обеспечения взаимодействия клиентской части приложения с серверной инфраструктурой
используется тестовый сервер mock-server, реализованный на платформе Node.js с применением библиотеки Express.

```angular2html
├── mock-server/
├── package.json
└── server.ts 
```

`package.json` - конфигурационный файл, нужен для настройки `mock-server` и последующего запуска серверной части.
`server.ts` - файл, который уже настраивает сервер и дает ему указания. Ниже разберем немного подробнее его.

### Инициализация сервера.
```angular2html
const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
```
`express` - создает приложение, к которому подключаются обработчики запросов.
`cors` - разрешает обращаться к сторонним API. `origin` подставляет в ответ источник запроса, а `credentials` разрешает
запросы с учетными данными(cookie файлы как пример).
`express.json()` - разбирает запрос из JSON тела, а все обработчики могут читать данные из `req.body`.


### Организация хранения данных.

Сервер создаёт четыре хранилища при запуске.

```angular2html
const flags = { checkout: 'split', reactPercent: 100, killSwitch: false };
const drafts = new Map<string, unknown>();
const idempotency = new Map<string, unknown>();
const analytics: unknown[] = [];
```

`flags` - Настройки выбора между Angular и React.

`drafts` -Черновики заказов. Ключ — ID черновика, значение — его содержимое.

`idempotency`	Ответы на запросы с заголовком Idempotency-Key. Ключ — значение этого заголовка.

`analytics`	Массив событий, которые прислал интерфейс.

К ним можно обращаться и менять, через API прописанные на серваки, ниже будут они прописаны.

`/api/flags` - Читает и меняет настройки выбора между Angular и React. По умолчанию React включён для 10% пользователей.

`/api/drafts/:id` - Сохраняет и возвращает черновик заказа по ID.

`/api/orders` - Имитирует создание заказа. При повторном запросе с тем же Idempotency-Key возвращает прежний orderId.

`/api/analytics` - Принимает события интерфейса и позволяет посмотреть, что пришло.

| Метод | Маршрут | Назначение |
|---|---|---|
| GET | `/api/flags` | Получение параметров отображения |
| POST | `/api/flags` | Изменение параметров отображения |
| GET | `/api/drafts/:id` | Получение черновика |
| PUT | `/api/drafts/:id` | Сохранение черновика |
| POST | `/api/orders` | Создание тестового заказа |
| GET | `/api/analytics` | Получение аналитических данных |
| POST | `/api/analytics` | Регистрация события |

В обще сложности настройка сервера, даже фантомного, позволяет нам работать и с React и с Angular
приложениями. Что в свою очередь очень сильно может помочь в разработки веба.


## Часть 2.2. Реализация оформления заказа на Angular.

Оболочкой проекта является Angular. В первоначальном виде он не решает какой компонент отдавать пользователю, а отдает 
свои страницы. В будущем он будет решать сам, свою версию страницы отдавать или отдавать собранную версию React страницы.

```angular2html
packages/
├── angular-shell/             # Оболочка приложения и Angular-версия
    ├── package.json
    ├── angular.json
    ├── proxy.conf.json        # Проксирует /api на mock-server
    ├── tsconfig.json
    ├── tsconfig.app.json
    └── src/
        ├── main.ts           # Запуск Angular
        ├── index.html
        ├── styles.css
        └── app/
            ├── app.component.ts
            ├── app.config.ts
            ├── app.routes.ts  # Маршрут /checkout
            ├── shell/
            │   ├── header.component.ts
            │   └── footer.component.ts
            ├── checkout-host/
            │   └── checkout-host.component.ts    # Выбор версии и черновик
            ├── checkout-angular/
            │   └── checkout-angular.component.ts # Форма на Angular
            └── services/
                ├── flags.service.ts
                └── react-loader.service.ts
```

Конфигурация Angular-приложения представлена следующими файлами.
- `package.json` — зависимости Angular-приложения и команды для его запуска и сборки.
- `angular.json` — настройки Angular CLI для сборки и локального запуска приложения.
- `proxy.conf.json` — перенаправление запросов `/api` на тестовый сервер при локальной разработке.
- `tsconfig.json` — общие настройки TypeScript и проверки шаблонов Angular.
- `tsconfig.app.json` — настройки компиляции приложения, включая точку входа `src/main.ts`.

- `styles.css` - общий стиль проекта Angular
- `index.html` - общий шаблон Angular
- `main.ts` - точка входа в Angular проект

- `app.component.ts` - корневой компонент. Отображает шапку, подвал и текущую страницу Angular.
- `app.config.ts` - общая конфигурация Angular..
- `app.routes.ts` - маршруты приложения. Перенаправляет `/` на `/checkout` и загружает компонент оформления заказа.


- `checkout-angular.component.ts` - форма оформления заказа на Angular. Отображает корзину, принимает адрес и способ доставки, отправляет заказ.
- `checkout-host.component.ts` - управляет страницей оформления. Показывает Angular- или React-версию, сохраняет общий черновик и переключается на Angular при сбое React или срабатывании `killSwitch`.
- `flags.service.ts` - загружает флаги с сервера и определяет, какую версию оформления показать пользователю.
- `react-loader.service.ts` - загружает React-бандл по запросу и кеширует результат загрузки.
- `footer.component.ts` - отображает подвал приложения.
- `header.component.ts` - отображает шапку приложения со ссылкой на страницу оформления заказа.

## Часть 2.3. Реализация оформления заказа на React.

React-приложение реализует пользовательский интерфейс оформления заказа и интегрируется в существующую Angular-оболочку.
Функциональность оформления заказа разделена на несколько компонентов React. Отвечающие за
корзину, доставку и само оформление заказа. React страницы собираются в JavaScript-модуля, а после
собранными модулями, распоряжаеться Angular, в зависимости от конфигурации.

```
├── react-checkout/           # React-версия оформления
    ├── package.json
    ├── index.html
    ├── tsconfig.json
    ├── vite.config.ts        # Собирает бандл в angular-shell/public
    └── src/
        ├── mount.tsx         # Подключение и отключение React
        ├── CheckoutApp.tsx   # Управление шагами оформления
        ├── styles.css
        └── components/
            ├── CartStep.tsx
            ├── AddressStep.tsx
            ├── PaymentStep.tsx
            └── ErrorBoundary.tsx
```
Конфигурация React-приложения представлена следующими файлами.
- `index.html` - HTML-заготовка в корне пакета.
- `package.json` - зависимости пакета и команды Vite для запуска, сборки и предпросмотра.
- `tsconfig.json` - настройки TypeScript для исходников React, включая поддержку JSX.
- `vite.config.ts` — конфигурация сборки React-приложения. Определяет точку входа, формат
выходного модуля и директорию размещения сформированного JavaScript-файла.

- `CheckoutApp.tsx` - управляет шагами оформления, обновляет черновик, проверяет адрес и рассчитывает итоговую стоимость.
- `mount.tsx` - подключает и отключает React-форму внутри Angular-оболочки. Использует Shadow DOM для изоляции стилей.
- `styles.css` - стили React-формы оформления заказа.

- `AddressStep.tsx` - форма ввода адреса доставки и вывода ошибок проверки.
- `CartStep.tsx` - корзина, ввод промокода и выбор способа доставки.
- `ErrorBoundary.tsx` - перехватывает ошибки рендеринга React и сообщает оболочке, чтобы она переключилась на Angular.(вся суть проекта)
- `PaymentStep.tsx` - показывает итоговую стоимость, отправляет заказ и выводит его номер.

## Часть 2.4. Общее ядро.
Для правильной работы Angular и React приложения, используется общее ядро логики и пакета `@market/checkout-core`.
В него входят, загрузка файлов и выбор версии, хранения черновых данных, расчет стоимости и скидки заказа. Использования
этих элементов в Angular и React, предотвращает дублирования кода и будущие обновления и отладка кода будут простыми.
```
└── core/                     # Общий код для обеих версий
	├── package.json
	├── tsconfig.json
	└── src/
		├── index.ts          # Экспорты пакета
		├── types.ts
		├── flags.ts          # Загрузка флагов и выбор версии
		├── draftStore.ts     # Хранение черновика
		├── pricing.ts        # Расчёт стоимости
		├── validation.ts     # Проверка адреса
		├── api.ts            # Запросы для черновиков и заказов
		└── analytics.ts      # Отправка событий
```

- `package.json` — описывает общий npm-пакет `@market/checkout-core` и указывает `src/index.ts` как точку входа для кода и типов.
- `tsconfig.json` — наследует общие настройки TypeScript из `tsconfig.base.json` и включает файлы из `src/` в проверку типов.

- `analytics.ts` — отправляет события оформления заказа с ID пользователя и версией интерфейса (Angular или React).
- `api.ts` — выполняет HTTP-запросы для загрузки и сохранения черновика и отправки заказа.
- `draftStore.ts` — хранит черновик в `localStorage`, загружает копию с сервера и выбирает более свежую по `updatedAt`.
- `flags.ts` — загружает флаги с сервера и определяет, какую версию оформления показать пользователю.
- `index.ts` — точка входа пакета `@market/checkout-core`. Экспортирует его общие функции и типы.
- `pricing.ts` — рассчитывает стоимость товаров, скидку по промокоду и итог с учётом доставки.
- `types.ts` — описывает общие типы данных для корзины, адреса, черновика, доставки и аналитики.
- `validation.ts` — проверяет заполнение адреса и формат почтового индекса, возвращает список ошибок.
## Часть 2.5. Механизм переключения между Angular и React.

Управление интерфейса зависит от внутренних настроек и процента отображения React для пользователей. Этим уже занимается
оболочка Angular через механизм Feature Flags, который располагается в `mock-server/server.ts`.

```ts
const flags = {
    checkout: 'split',
    reactPercent: 100,
    killSwitch: false
};
```
| Параметр | Назначение |
|---|---|
| `checkout` | Определяет режим отображения приложения |
| `reactPercent` | Определяет процент пользователей React-версии |
| `killSwitch` | Активирует принудительное переключение на Angular |

При активации `killSwitch` приоритет получает Angular-версия независимо от остальных параметров конфигурации.

## Часть 2.6. Сравнение пользовательских интерфейсов Angular и React.

![img.png](images/img2.png)
Рисунок 1 — Интерфейс оформления заказа на Angular

![img.png](images/img.png)
Рисунок 2 — Результат оформления заказа на Angular

![img.png](images/img3.png)
Рисунок 3 — Выбор способа доставки и применение промокода в React

![img.png](images/img4.png)
Рисунок 4 — Заполнение адреса доставки в React

![img.png](images/img5.png)
Рисунок 5 — Подтверждение стоимости заказа в React

![img.png](images/img6.png)
Рисунок 6 — Результат оформления заказа на React


# Глава 3. Практическая реализация миграции с Angular на React.

## Часть 3.0. Анализ первоначального исходного кода.

В качестве исходного кода и архитектуры, использовались предоставленный в `ТЗЭ [GoqyLi].md`.
Предоставляет заготовки React и Angular версии с общим ядром.

В начале проекта были выявленны проблемы:

* Отсутствие полноценной синхронизации черновиков между Angular и React.
* Недостаточная изоляция стилей React-компонентов.
* Отсутствие автоматического переключения на Angular при активации аварийного режима.
* Неполная обработка ошибок загрузки React-модуля.
* Отсутствие единой регистрации отдельных событий пользовательской активности.
* Возможность повторного создания заказа при повторной отправке запроса.


## Часть 3.1. Доработка Angular-компонентов.


Первоначальная Angular-версия осуществляла изменение данных заказа непосредственно внутри компонента.

Изначальный код
```ts
onPromo(e: Event) {
    const value = (e.target as HTMLInputElement).value;

    if (this.draft)
        this.draft = {
            ...this.draft,
            promoCode: value,
            updatedAt: Date.now()
        };
}
```

При изменении промокода обновлялось локальное состояние компонента.
Передача обновлённых данных родительскому компоненту отсутствовала.

Для обеспечения синхронизации был реализован механизм передачи данных посредством EventEmitter.

Итоговая реализация

```ts
@Input() draft: Draft | null = null;

@Output() draftChange = new EventEmitter<Draft>();
```
Декоратор @Input() обеспечивает получение черновика от родительского компонента. 
Декоратор @Output() используется для передачи обновлённого состояния обратно в Angular-оболочку.

```ts
onPromo(e: Event) {
    if (!this.draft) return;

    const value = (e.target as HTMLInputElement).value;

    const next = {
        ...this.draft,
        promoCode: value,
        updatedAt: Date.now()
    };

    this.draft = next;
    this.draftChange.emit(next);
}
```

После внесения изменений каждый ввод промокода сопровождается созданием обновлённого объекта
заказа и его передачей родительскому компоненту.

Аналогичный механизм применяется при изменении адреса и способа доставки.

## Часть 3.2. Реализация пользовательского интерфейса на React.

React-версия оформления заказа использует компонентную структуру 
с последовательным переходом между этапами оформления.

| Компонент | Функциональность |
|---|---|
| `CartStep` | Корзина, промокод и способ доставки |
| `AddressStep` | Заполнение адреса |
| `PaymentStep` | Подтверждение и отправка заказа |
| `CheckoutApp` | Управление состоянием и переходами |
| `ErrorBoundary` | Обработка ошибок рендеринга |

Управление состоянием приложения
Для управления текущим состоянием заказа используется React-хук `useState`.

```ts
const [local, setLocal] = useState<Draft | null>(draft);

const [step, setStep] =
    useState<'cart' | 'address' | 'payment'>('cart');
```

Переменная `local` содержит текущее состояние черновика. 
Переменная `step` определяет отображаемый этап оформления заказа.
Обновление состояния заказа
В React-приложении используется функция `update`, принимающая изменённые поля черновика.

```ts
const update = (patch: Partial<Draft>) => {
    if (!local) return;

    const next: Draft = {
        ...local,
        ...patch,
        updatedAt: Date.now()
    };

    setLocal(next);
    onDraftChange(next);
};
```

После изменения данных функция `setLocal()` обновляет состояние React-компонента,
а `onDraftChange()` передаёт актуальный черновик Angular-оболочке.
Управление этапами оформления

```ts
{step === 'cart' && (
    <CartStep
        draft={local}
        onChange={update}
        onNext={() => {
            track('checkout_step_completed', {
                step: 'delivery'
            });

            setStep('address');
        }}
    />
)}
```

При завершении этапа выбора доставки регистрируется аналитическое
событие и выполняется переход к заполнению адреса.

```ts
{step === 'address' && (
    <AddressStep
        draft={local}
        errors={errors}
        onChange={update}
        onBack={() => setStep('cart')}
        onNext={() => {
            track('checkout_step_completed', {
                step: 'address'
            });

            setStep('payment');
        }}
    />
)}
```

После заполнения адреса осуществляется переход к подтверждению заказа.

```ts
{step === 'payment' && (
    <PaymentStep
        draft={local}
        total={total}
        errors={errors}
        onChange={update}
        onBack={() => setStep('address')}
    />
)}
```


## Часть 3.3. Сравнение реализации Angular и React.

В процессе миграции были сохранены основные функциональные возможности первоначального интерфейса.

Обработка пользовательского ввода
Реализация Angular:

```xml
<input
    [value]="draft?.promoCode ?? ''"
    (input)="onPromo($event)"
/>
```
Реализация React:
```ts
<input
    value={draft.promoCode ?? ''}
onChange={(e) =>
onChange({ promoCode: e.target.value })
}
/>
```

Angular использует механизм привязки свойств и событий шаблона. React использует JSX и 
обработчики событий, передаваемые компонентам через свойства.


Расчёт стоимости заказа
Реализация Angular:
```ts
total(): number {
if (!this.draft) return 0;

    return calcGrandTotal(
        this.draft.items,
        this.draft.deliveryMethod,
        this.draft.promoCode
    );
}
```
Реализация React:
```ts
const total = useMemo(
    () => (
        local
            ? calcGrandTotal(
                local.items,
                local.deliveryMethod,
                local.promoCode
            )
            : 0
    ),
    [local]
);
```
Обе реализации используют функцию `calcGrandTotal` из общего пакета `@market/checkout-core`.

В React дополнительно применяется `useMemo`, позволяющий повторно использовать результат предыдущего вычисления при неизменных зависимостях.
Проверка адреса доставки
Реализация Angular:
```ts
errors(): string[] {
    return validateAddress(
        this.draft?.address ?? null
    );
}
```

Реализация React:
```ts
const errors = useMemo(
    () => validateAddress(local?.address ?? null),
    [local?.address]
);
```

Использование общей функции `validateAddress()` обеспечивает единые правила проверки вводимых данных.
Сравнительная характеристика реализаций

## Часть 3.4. Поэтапное внедрение React.

Для постепенного внедрения React-версии используется механизм распределения пользователей для выдачи React версии.
Определение группы пользователя
Файл: `flags.ts`

```ts
export function hashToPercent(userId: string): number {
let h = 0x811c9dc5;

    for (let i = 0; i < userId.length; i++) {
        h ^= userId.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }

    return (h >>> 0) % 100;
}
```

Функция преобразует идентификатор пользователя в целое число от 0 до 99.

Полученное значение сравнивается с установленным процентом внедрения React.

```ts
export function resolveVariant(
userId: string,
cfg: FlagsConfig
): CheckoutVariant {
if (cfg.killSwitch) return 'angular';

    if (cfg.checkout === 'angular')
        return 'angular';

    if (cfg.checkout === 'react')
        return 'react';

    return hashToPercent(userId) < cfg.reactPercent
        ? 'react'
        : 'angular';
}
```

### Этап 1. Внедрение React для 1% пользователей

```ts
const flags = {
checkout: 'split',
reactPercent: 1,
killSwitch: false
};
```
На первом этапе React-версия предоставляется пользователям, для которых результат хеширования равен нулю.

Цель этапа заключается в первичной проверке загрузки React-модуля,
корректности оформления заказа и обработки возникающих ошибок.

### Этап 2. Внедрение React для 10% пользователей

```ts
const flags = {
checkout: 'split',
reactPercent: 10,
killSwitch: false
};
```
На втором этапе диапазон пользователей React-версии расширяется до значений хеша от 0 до 9 включительно.

Предусматривается сравнительный анализ количества ошибок и успешно оформленных заказов.
### Этап 3. Внедрение React для 50% пользователей

```ts
const flags = {
checkout: 'split',
reactPercent: 50,
killSwitch: false
};
```
На третьем этапе пользователи распределяются между Angular- и React-версиями в ожидаемом соотношении 50 на 50.

Данный этап предназначен для проведения сравнительного анализа производительности, стабильности и конверсии обеих реализаций.
### Этап 4. Внедрение React для 100% пользователей
```ts
const flags = {
checkout: 'split',
reactPercent: 100,
killSwitch: false
};
```
На заключительном этапе все пользователи получают React-версию оформления заказа при штатной загрузке приложения.

Angular продолжает выполнять функции оболочки и резервной реализации интерфейса.