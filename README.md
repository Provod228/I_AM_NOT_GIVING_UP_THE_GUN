# Миграция «Оформления заказа» с Angular на React под трафиком

## 1. Анализ текущего состояния

Оформление заказа было написано на Angular. Выкатить React-версию сразу всем пользователям нельзя: ошибка в checkout напрямую снижает выручку. Поэтому миграция идёт по схеме strangler-fig: Angular-оболочка остаётся на месте, а новая React-версия встраивается в один экран и включается флагом.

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

```bash
npm install
npm run build:react
npm run dev:mock
npm run dev:angular
```

Страница: `http://localhost:4200/checkout?user=user-1`. События аналитики: `http://localhost:4000/api/analytics`.


# Глава 2. Самородок внутри кода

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

## Часть 2.0. С чем вообще работать?

Перед тем как разбирать проект, хотелось бы рассмотреть небольшую папку `mock-server`, который
как костыль, заменяет серверную часть проекта.

```angular2html
├── mock-server/
├── package.json
└── server.ts 
```

`package.json` - конфигурационный файл, нужен для настройки `mock-server` и последующего запуска серверной части.
`server.ts` - файл, который уже настраивает сервер и дает ему указания. Ниже разберем немного подробнее его.

### Создает настройки сервера
```angular2html
const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
```
`express` - создает приложение, к которому подключаются обработчики запросов.
`cors` - разрешает обращаться к сторонним API. `origin` подставляет в ответ источник запроса, а `credentials` разрешает
запросы с учетными данными(cookie файлы как пример).
`express.json()` - разбирает запрос из JSON тела, а все обработчики могут читать данные из `req.body`.


### Данные в памяти

Сервер создаёт четыре хранилища при запуске.

`flags` - Настройки выбора между Angular и React.

`drafts` -Черновики заказов. Ключ — ID черновика, значение — его содержимое.

`idempotency`	Ответы на запросы с заголовком Idempotency-Key. Ключ — значение этого заголовка.

`analytics`	Массив событий, которые прислал интерфейс.

К ним можно обращаться и менять, через API прописанные на серваки, ниже будут они прописаны.

`/api/flags` - Читает и меняет настройки выбора между Angular и React. По умолчанию React включён для 10% пользователей.

`/api/drafts/:id` - Сохраняет и возвращает черновик заказа по ID.

`/api/orders` - Имитирует создание заказа. При повторном запросе с тем же Idempotency-Key возвращает прежний orderId.

`/api/analytics` - Принимает события интерфейса и позволяет посмотреть, что пришло.

В обще сложности настройка сервера, даже фантомного, позволяет нам работать и с React и с Angular
приложениями. Что в свою очередь очень сильно может помочь в разработки веба.


## Часть 2.1. Что по Angular?

Сам проект опирается на Angular версию проекта, в будущем она будет как подстраховка к React проекту.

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

Ниже будут представлены конфигурационные файлы Angular, которые почти не изменились с создания проекта.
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

## Часть 2.2. Что прячет React в данном проекте?

React проект должен заменить весь Angular. Чтобы в основном отображался только он, а при проблемах с выводами, Angular прикрывал битые страницы React.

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

- `index.html` - HTML-заготовка в корне пакета.
- `package.json` - зависимости пакета и команды Vite для запуска, сборки и предпросмотра.
- `tsconfig.json` - настройки TypeScript для исходников React, включая поддержку JSX.
- `vite.config.ts` - собирает `mount.tsx` в бандл `react-checkout.js` и помещает его в `angular-shell/public/react-checkout/`.(данного файла нету в схемах, потому что его можно в любой момент собрать и пересобрать)

- `CheckoutApp.tsx` - управляет шагами оформления, обновляет черновик, проверяет адрес и рассчитывает итоговую стоимость.
- `mount.tsx` - подключает и отключает React-форму внутри Angular-оболочки. Использует Shadow DOM для изоляции стилей.
- `styles.css` - стили React-формы оформления заказа.

- `AddressStep.tsx` - форма ввода адреса доставки и вывода ошибок проверки.
- `CartStep.tsx` - корзина, ввод промокода и выбор способа доставки.
- `ErrorBoundary.tsx` - перехватывает ошибки рендеринга React и сообщает оболочке, чтобы она переключилась на Angular.(вся суть проекта)
- `PaymentStep.tsx` - показывает итоговую стоимость, отправляет заказ и выводит его номер.

## Часть 2.3. То что не входило в планы 2.1 и 2.2...
А теперь перейдем к самому важному, откуда берутся уже готовые отформатированные  данные и где они обрабатываться? В `core` заключена вся логика проекта, которой пользуются и Angular и React в своих представлениях.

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
## Часть 2.4. Как это щняга работает?

Все управление проектом строиться через `mock-server/server.ts` и одной настройки в переключениями версии. А именно в 8 строке.
```ts
const flags = { checkout: 'split', reactPercent: 10, killSwitch: false };
```

Чтобы мы поменяли версию, а точнее процент введения с Angular на React, стоит обратить внимание на аргумент `reactPercent`. Меняя ее в процентах, мы меняем на столько проект с Angular на React. Если понадобиться отключить React, то выше была указана kill switch команда.

## Часть 2.5. Как это выглядит?

![img.png](images/img2.png)
Angular версия до оформления заказа

![img.png](images/img.png)
Angular версия после оформления заказа

![img.png](images/img3.png)
React версия, ввод промокода и выбор доставки

![img.png](images/img4.png)
React версия, адрес доставки

![img.png](images/img5.png)
React версия, до оформления заказа

![img.png](images/img6.png)
React версия, после оформления заказа