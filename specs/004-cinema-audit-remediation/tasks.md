# Задачі · CinemaPlatform × CinemaLoyalty

[Вимоги](spec.md) · [Етапи, контракти та команди](plan.md)

**Стан — у роботі.** P0 означає залежність безпечного випуску відповідного режиму, P1 — коректність бізнес-поведінки, P2 — керованість і масштабування. Номер задачі не задає пріоритет. Почати з T001, далі T002, T007, T014, T015 і T026. У задачах двох проєктів окремо фіксувати результат кожної сторони та перевірку між ними.

**Як закрити задачу.** Спочатку написати наведений сценарій і зафіксувати очікувану причину падіння. Потім виконати мінімальну зміну і повторити той самий сценарій та перелічені набори з плану. Для документації й залежностей замість тесту зафіксувати початкову розбіжність та перевірити результат. Позначати задачу виконаною після перевірки критерію, включно з негативними випадками. Назви тестів нижче запропоновані. Для нового стану БД потрібні окремі міграції у P `src/Cinema.Infrastructure/Migrations` або L `prisma/migrations`. Знак + позначає запропонований новий файл. Пізніші задачі використовують його без +.

## Карта файлів

P та L визначені у [специфікації](spec.md). Шляхи відносні до кореня відповідного репозиторію.

| Скорочення | Повний шлях або склад |
|---|---|
| A | `P/src/Cinema.Application` |
| I | `P/src/Cinema.Infrastructure` |
| H | `P/src/Host/Cinema.Api` |
| O | `P/src/Modules/Orders/Cinema.Orders.Application` |
| D | `P/src/Modules/Orders/Cinema.Orders.Domain` |
| PT | `P/tests/Cinema.OrdersTests` |
| S | `L/src/loyalty` |
| LT | `L/test/integration` |
| DB | `L/prisma/schema.prisma` |
| CO | `O/Orders/Services/OrderCheckoutOrchestrator.cs` |
| PROTO | `P/src/Cinema.Infrastructure/Protos/loyalty.proto + L/src/proto/loyalty/v1/loyalty.proto` |

## Покриття аудиту

| Пункт | Задачі | Перший критерій перевірки |
|---|---|---|
| AUD-01 · Результат дебету | T007, T008, T009, T013, T024 | AC-01 |
| AUD-02 · Компенсація | T007, T010, T011, T013, T024, T028 | AC-02 |
| AUD-03 · Платіжна спроба | T007, T011, T012, T013, T024, T027, T028, T031, T036, T040, T041 | AC-03 |
| AUD-04 · Сторнування | T018, T022, T024, T036, T041, T045, T046 | AC-04 |
| AUD-05 · Доступний баланс | T014, T020, T024, T030, T042, T043, T046, T048 | AC-05 |
| AUD-06 · Залежності | T002 | AC-06 |
| AUD-07 · Ціна | T006, T009, T024, T030, T034, T048 | AC-07 |
| AUD-08 · GOLD | T011, T018, T024, T028, T029, T034, T044 | AC-08 |
| AUD-09 · Формат tier | T004, T024, T038 | AC-09 |
| AUD-10 · VIP і BULK | T017, T021, T022, T024, T045 | AC-10 |
| AUD-11 · Знімок умов | T019, T021, T024, T028, T046 | AC-11 |
| AUD-12 · Період | T015, T021, T022, T024, T036, T042, T045 | AC-12 |
| AUD-13 · Коригування | T005, T024, T029, T037, T044 | AC-13 |
| AUD-14 · Нагадування | T016, T024, T047 | AC-14 |
| AUD-15 · Бронювання | T003, T024, T027, T033, T035, T039 | AC-15 |
| AUD-16 · Пагінація | T023, T024, T043 | AC-16 |
| AUD-17 · Режим роботи | T001, T020, T021, T025, T026, T030, T031, T032, T033, T035, T037, T038, T039, T040, T041, T042, T048 | AC-17 |

## A · Базова перевірка

### T001 · Прив’язати аудит до виконуваного коду

- [x] **P0 · P+L** · AC-17 · Залежить від —.
- **Файли** — `P/docs/checkout-payment-decoupling.md`, `L/docs/loyalty-economy-architecture-spec.md`, `L/README.md`, `P/README.md`.
- **Сценарій і результат** — Для кожного AUD знайдено виконуваний шлях або явну межу. Для вже виправленого пункту зберегти доказ і пропустити повторну реалізацію. Перевірити доступність одноразових середовищ.
- **Робота** — Перевірити Git-корені, обидві SHA, відмінності 52f5354, реєстрацію DI, фактичні handler і jobs. Якщо .git вказує на старий каталог, використовувати справні checkout. Зафіксувати матрицю Active / Dormant / Planned, режим, власника, точку входу й доказ.
- **Перевірка** — Статично.

#### T001 · Стан на прийманні T025

| Шлях | Локальний стан |
|---|---|
| Бронювання і checkout | Platform 75f460c, фільтр ClientConfirmationFilter. Суворий режим у транспортних тестах, сумісний за замовчуванням. |
| Адміністративне коригування | Ключ клієнта через Platform до Loyalty edce346. |
| Клієнти | SPA 8b85021 виконує однокроковий checkout і modify-points. Тестовий клієнт Platform підтверджує наявне бронювання. |
| Економіка | Дозволено ізольоване демо з Mock. Межі увімкнення й відкату у [рішенні](acceptance.md). |

#### T001 · Матриця виконання на базових ревізіях

P `audit-platform` — `63cdbb0cfc9e7b04697807cd5de15141cbd23df4`. L `audit-loyalty` — `e57771795447dd3322cfe69bc939b9dc035c2d5f`. Обидва дерева від погоджених баз. Active — підключено в базовій версії, Dormant — реалізовано окремо, Planned — цільова зміна. Колонка AUD містить номер пункту з таблиці покриття.

| AUD | Власник і режим | Точка входу та межа |
|---|---|---|
| 01 | P Orders → L Active | CO ProcessPaymentFlowAsync → GrpcLoyaltyService → LoyaltyService.deductPoints. Replay в L не вирішує втрату відповіді в P |
| 02 | P Orders Active | CO викликає компенсацію після невдачі, GoldCheckoutRecoveryWorker відновлює GOLD. Незалежне стійке відновлення кожного кроку Planned |
| 03 | P Active mock | I/ConfigureInfrastructureServices.cs реєструє IPaymentService → MockPaymentService. Payments з доказами та реальний адаптер Planned |
| 04 | P → L Active | PaidOrderCancellation → LoyaltyExpirationService.refundPoints відновлює дебет. Відкликання прав покупки за окремим фактом Planned |
| 05 | L Active | getBalance, getFullProfile, calculateDiscount і deductPoints читають balance, expirePoints працює через LoyaltyQueueProcessor. Облік джерел Dormant |
| 06 | P Active | I/ConfigureInfrastructureServices.cs → AddStackExchangeRedis. Базовий restore розв’язує SignalR 8.0.23 і MessagePack 2.5.301 |
| 07 | P Active | CalculateCheckoutPreviewQueryHandler і CO.ResolveLoyaltyDiscountAsync. Спільний обов’язковий quote Planned |
| 08 | P → L Active | CO → useGoldUpgrade / rollbackGoldUpgrade, job GOLD_RESET. Незалежний резерв місяця D8 Planned |
| 09 | L → P Active | AdminLoyaltyService.getUsersGrpc → LoyaltyMapper.toGrpcTier → GrpcLoyaltyService.GetUsersAsync. Текстовий контракт перевірити окремо від enum |
| 10 | L Active | ticket-purchased.consumer → processTicketPurchase → saveDispatchIntents за seatClass. Підрахунок складу після завершення Planned |
| 11 | L Active | processTicketPurchase → resolveMultiplier при обробці. Незмінний знімок до оплати Planned |
| 12 | L Active | LoyaltySchedulerProducer → LoyaltyQueueProcessor → resetAnnualStats обнуляє yearPoints і yearVisits без періоду |
| 13 | P → L Active | AdminLoyaltyController → GrpcLoyaltyService → modifyPointsGrpc під блокуванням. Replay operationId Planned |
| 14 | L → P Active | notifyExpiringUsers → rabbitClient.emit → PointsExpiringConsumer. Стійкий намір доставки Planned |
| 15 | P Active | CreateOrderCommandHandler і ReserveOrderCommandHandler → OrderReservationWorkflow.ReserveAsync перевіряє блокування місць. Збереження результату за ключем Planned |
| 16 | L Active | getTransactionHistoryGrpc сортує за createdAt, getUsersGrpc за lifetimePoints. Унікальний другий ключ Planned |
| 17 | P + L | Active через AddOrdersApplication, ConfigureServices.cs, ConfigureInfrastructureServices.cs та LoyaltyModule. Новий режим Planned за D5, T030 → T024 → T025 |

У L зміни 52f5354 відносно e577717 охоплюють README, profile-concurrency, Prisma, міграцію, points-allocation і тест expiry-ledger. У базі вже існують expireSourcePoints, expirePointsBatch, debitCheckoutPoints та refundCheckoutPoints. Виклики чинних RPC і jobs обходять ці функції. У T020 звірити реалізації без повторного створення чи сліпого перенесення міграції. Для перевірки активного шляху запускати P-U і L-PG, окремо перевіряти записи ledger. Цільовий режим залишити вимкненим до D5. Зупинка й відкат за §4 плану. Docker доступний, тестові Redis та PostgreSQL ізольовано на loopback.

### T002 · Оновити залежності, які давали попередження

- [x] **P0 · P** · AC-06 · Залежить від T001.
- **Файли** — `P/Directory.Packages.props`, `I/Cinema.Infrastructure.csproj`, `P/tests/Cinema.BookingTests/TicketHubIntegrationTests.cs`.
- **Сценарій і результат** — Початковий аудит показує проблемні версії або вже наявне виправлення. Після оновлення ці advisory відсутні в усіх affected projects. Доставка в потрібну SignalR-групу працює з Redis і без нього.
- **Робота** — Зняти resolved graph до зміни. Підібрати сумісний виправлений набір за актуальними advisory GHSA-334f-vvp4-7g6p, GHSA-wr8v-9x5q-ggcm, GHSA-qhrr-8q5h-9q3h. Перевірити, звідки приходить транзитивний пакет. Змінити мінімум централізованих версій.
- **Перевірка** — P-DEP, P-ALL.

## B · Клієнтські контракти

### T003 · Повернути початковий результат повторного бронювання

- [x] **P2 · P** · AC-15 · Залежить від T026.
- **Файли** — `H/Controllers/OrdersController.cs`, `O/Commands/CreateOrder/ReserveOrderCommand.cs`, `O/Commands/CreateOrder/ReserveOrderCommandHandler.cs`, `O/Services/OrderReservationService.cs`, `I/Persistence/ApplicationDbContext.cs`, `PT/OrderReservationPostgresTests.cs`.
- **Сценарій і результат** — ReservationReplay — два одночасні виклики і втрата відповіді дають один orderId. Змінені місця дають конфлікт, інший суб’єкт не бачить чужу відповідь. Після скасування повтор не відновлює місця.
- **Робота** — Приймати Idempotency-Key як requestId за D3. До перевірки вже витраченого Redis lock читати власний завершений результат. Канонізувати множину перевірених місць. Унікальний запис (userId, requestId), початкова відповідь і бронювання комітяться разом. На конфлікті перечитати результат у свіжому контексті.
- **Перевірка** — P-PG, E2E.

### T004 · Узгодити рівні в усіх admin-відповідях

- [x] **P1 · P+L** · AC-09 · Залежить від T026.
- **Файли** — `A/Loyalty/Validators/GetAdminUsersQueryValidator.cs`, `I/Services/GrpcLoyaltyService.cs`, `S/admin-loyalty.service.ts`, `L/src/common/grpc-request.pipe.ts`, `L/src/grpc-boundary.spec.ts`.
- **Сценарій і результат** — AdminTierRoundTrip — для кожного tier значення відповіді придатне для пошуку. gold → GOLD, порожній → усі, BASE → помилка валідації. User profile залишається сумісним.
- **Робота** — Почати з round-trip через реальний proto-loader. Повертати текстові назви для balance, list, modify і grant. Не змінювати числовий mapper звичайного профілю. Нормалізувати фільтр на P до RPC. Перевірити старих споживачів числових рядків за D3.
- **Перевірка** — L-U, RPC.

### T005 · Захистити ручне коригування від повтору

- [x] **P1 · P+L** · AC-13 · Залежить від T001, T004.
- **Файли** — `H/Controllers/AdminLoyaltyController.cs`, `A/Loyalty/ModifyUserPoints/ModifyUserPointsCommandHandler.cs`, `A/Common/Interfaces/IAdminLoyaltyService.cs`, `I/Services/GrpcLoyaltyService.cs`, `PROTO`, `S/loyalty.controller.ts`, `S/admin-loyalty.service.ts`, `DB`, `+LT/admin-adjustment.integration-spec.ts`.
- **Сценарій і результат** — AdminAdjustmentReplay — баланс 100, паралельні +25 з одним ID дають 125, інший ID дає 150. Повтор першого повертає 125 без нових записів. Змінені actor, reason, target або amount дають конфлікт.
- **Робота** — Відобразити Idempotency-Key у стабільний operationId і передати до L. Брати оператора з перевіреної ідентичності. Під profile lock зберігати ідентичність, параметри та первісну відповідь разом із балансом, ledger і outbox. Уникати нового ключа на повторі. Перевірити підтримку старих клієнтів за D3.
- **Перевірка** — L-PG, RPC.

### T006 · Узгодити preview і фактичне погодження ціни

- [x] **P0 · P+L** · AC-07 · Залежить від T026.
- **Файли** — `A/Orders/Queries/CalculateCheckoutPreview/CalculateCheckoutPreviewQueryHandler.cs`, `H/Controllers/OrdersController.cs`, `O/Commands/StartCheckout/StartCheckoutCommand.cs`, `O/Commands/CreateOrder/CreateOrderCommandHandler.cs`, `CO`, `S/loyalty-discount.spec.ts`, `PT/OrderCheckoutCharacterizationTests.cs`.
- **Сценарій і результат** — QuoteChanged — 149/150, баланс 74/75, зміна доступного залишку між preview та checkout. При втраті потрібної знижки або зміні підсумку грошових викликів 0. Погоджений checkout 150 − 75 = 75. Перевірити здешевлення, незмінну суму з іншим складом і незмінність TTL.
- **Робота** — Preview без резервів. Перевіряти серверний quoteId, користувача, опції, строк, версію та всі складові за D1.1. Обидва маршрути застосовують GOLD перед балами. За зміни повернути 409 Order.QuoteChanged з новою пропозицією для чинного бронювання. Нова згода має новий Idempotency-Key. Той самий ключ з іншим quoteId дає конфлікт.
- **Перевірка** — P-U, L-U, RPC.

## C · Платіж та відновлення

### T007 · Зберегти спробу разом із захопленням замовлення

- [x] **P0 · P** · AC-01, AC-02, AC-03 · Залежить від T001.
- **Файли** — `CO`, `O/Orders/Services/CheckoutOrderLock.cs`, `+D/Entities/CheckoutAttempt.cs`, `I/Persistence/ApplicationDbContext.cs`, `+PT/CheckoutAttemptPostgresTests.cs`.
- **Сценарій і результат** — SingleLiveAttempt — два checkout дають одну спробу. Переривання перед commit залишає Pending без спроби, після commit — відновлюваний запис. Застарілий власник не завершує чужий крок.
- **Робота** — Замінити розрив між conditional update і записом наміру короткою транзакцією. Додати унікальність активної спроби для orderId, незмінні параметри і версію власника. Перевіряти стан під час відновлення. Для старого Processing без доказів створити шлях ручної звірки без нового charge. Підготувати поля для ключа D3 і канонічних параметрів спроби. Відрізняти replay від нової спроби.
- **Перевірка** — P-PG.

### T008 · Забезпечити остаточне закриття невизначеного дебету

- [x] **P0 · L+P** · AC-01 · Залежить від T007, T026.
- **Файли** — `PROTO`, `S/loyalty.controller.ts`, `S/loyalty.service.ts`, `S/point-command-idempotency.ts`, `DB`, `LT/point-command-idempotency.integration-spec.ts`, `A/Common/Interfaces/ILoyaltyService.cs`, `I/Services/GrpcLoyaltyService.cs`.
- **Сценарій і результат** — CloseVsDelayedDebit — дві транзакції зі штучним бар’єром. Або один Applied, або ClosedWithoutDebit і 0 списань. Перестановка порядку, повтор, інша сума та чужий профіль не змінюють результат.
- **Робота** — Реалізувати ResolveCheckoutDebit з плану. Узгодити гонку першого списання та закриття за однаковою стійкою ідентичністю навіть за відсутності профілю. Закритий запис забороняє пізній debit. Неоднозначний legacy ledger передати на звірку. До оновлення всіх writer режим закриття вимкнено.
- **Перевірка** — L-PG, RPC.

### T009 · Розділити відмову та втрату відповіді в checkout

- [x] **P0 · P** · AC-01, AC-07 · Залежить від T006, T008.
- **Файли** — `I/Services/GrpcLoyaltyService.cs`, `A/Common/Interfaces/ILoyaltyService.cs`, `CO`, `O/Queries/GetOrderStatus/GetOrderStatusQuery.cs`, `PT/OrderCheckoutCharacterizationTests.cs`, `PT/CheckoutAttemptPostgresTests.cs`.
- **Сценарій і результат** — DeductResponseLost — втрата відповіді після commit дає один дебет. До підтвердження немає charge. Остаточно скасована спроба не створює нового дебету. Після вже виконаного refund немає нового charge.
- **Робота** — Явно розділити Applied, Rejected та Unknown. Для неясного внутрішнього результату старого RPC також використовувати звірку. Писати дебет та вихідний ключ до виклику. Розрізняти повтор активного наміру і завершення скасованого. На Unknown заборонити звичайний FailOrder. Якщо потрібен GOLD, дебет дозволений лише за підтвердженого резерву. Зберегти початкові ключі deduct/refund з плану.
- **Перевірка** — P-PG, RPC.

### T010 · Відновлювати компенсації після відмови платежу

- [x] **P0 · P+L** · AC-02 · Залежить від T009.
- **Файли** — `CO`, `+H/Services/CheckoutRecoveryWorker.cs`, `H/Program.cs`, `I/Services/PaidOrderCancellation.cs`, `S/loyalty-expiration.service.ts`, `PT/CheckoutAttemptPostgresTests.cs`, `LT/point-command-idempotency.integration-spec.ts`.
- **Сценарій і результат** — RefundInterrupted — 200 → 125 після списання 75 → 200 після компенсації. Перезапуск перед викликом, після commit L і перед локальною відміткою дає по одному debit/refund. Permanent conflict видно оператору.
- **Робота** — Перед RefundPoints зберегти статус, суму, debit reference та початковий ключ. Виконувати мережу поза транзакцією з незалежним обмеженим часом. Додати захоплення, повтор після втрати оренди і ручну звірку. Не дублювати власника paid cancellation.
- **Перевірка** — P-PG, L-PG, E2E.

### T011 · Зберегти бронювання при відмові GOLD та захистити місячний резерв

- [x] **P0 · P+L** · AC-08, AC-02, AC-03 · Залежить від T010.
- **Файли** — `CO`, `D/Entities/Order.cs`, `H/Services/GoldCheckoutRecoveryWorker.cs`, `O/Queries/GetOrderStatus/GetOrderStatusQuery.cs`, `PT/OrderCheckoutCharacterizationTests.cs`, `PT/OrderReservationPostgresTests.cs`, `PROTO`, `S/loyalty.service.ts`, `DB`, `+LT/gold-reservation.integration-spec.ts`.
- **Сценарій і результат** — Замінити очікування Gold_Consumption_Failure_Leaves_Order_Pending і Unknown_Payment_Outcome_Still_Compensates_Gold_And_Retains_Points_For_Reconciliation. Перевірити Pending + Reserved, 200 → 250 грошима лише після згоди, відмову повторного GOLD, скасування і TTL. Pending платежу, RequiresAction, Unknown та зниження tier після старту не звільняють квоту. Видача використовує, decline звільняє, новий місяць незалежний.
- **Робота** — За D1.2 завершити лише спробу, зберегти заборону GOLD для orderId. Без дебету й після врегулювання ефектів дозволити новий quote без GOLD у початковому TTL. Для Unknown Use відновлювати той самий резерв. У L захистити початковий UTC-місяць, власника й версію від stale worker. До платежу підтвердити захист резерву. За D8 прибрати безумовне звільнення у finally та worker.
- **Перевірка** — P-PG, L-PG, RPC, E2E.

### T012 · Підготувати модуль Payments, стійкий імітатор і комплект інтегратора

- [x] **P0 · P** · AC-03 · Залежить від T007.
- **Файли** — `A/Common/Interfaces/IPaymentService.cs`, `A/Common/Models/Payments/PaymentResult.cs`, `I/Services/MockPaymentService.cs`, `I/ConfigureInfrastructureServices.cs`, `PT/MockPaymentServiceTests.cs`, `+PT/PaymentAdapterContractTests.cs`, `I/Services/RefundOperationStore.cs`, `+P/docs/payment-provider-integration.md`.
- **Сценарій і результат** — ProviderContract — синхронна відповідь, RequiresAction, Pending, повтор callback, outage, timeout після commit, decline, втрачений результат refund. Lookup не списує. Конфлікт суми чи валюти ізолюється. Нуль не викликає провайдера. Перевірити всі п’ять операцій D2, окремі стабільні ключі оплати й повернення, затримки, Unknown і повний цикл покупки та повернення. У production з mock платіжний функціонал не запускається.
- **Робота** — За D2 реалізувати контракт п’яти операцій та MockPaymentProvider. В інструкції навести приклади запитів і відповідей, переходи станів, запуск тестів, DI, конфігурацію, статуси, ключі, точність сум, валюту, callback, lookup та повтори. Реалізувати незалежні charge/refund і пошук обох, зберігаючи одну грошову історію через наявну основу повернень. Стан імітатора переживає restart P. Винести спільний набір тестів для T031.
- **Перевірка** — P-U, P-PG, MOCK.

### T013 · Завершувати оплату за доказами після перезапуску

- [x] **P0 · P** · AC-03, AC-01, AC-02 · Залежить від T011, T012, T027.
- **Файли** — `CO`, `H/Services/CheckoutRecoveryWorker.cs`, `O/EventHandlers/OrderPaidIntegrationEventHandler.cs`, `I/Persistence/Interceptors/DispatchDomainEventsInterceptor.cs`, `PT/CheckoutAttemptPostgresTests.cs`.
- **Сценарій і результат** — SuccessThenCrash — успіх у вікні дає один Paid, PaidAt, набір Valid та одну purchase-подію. Повтор після EndTime повертає попередній успіх. Перше підтвердження після EndTime не видає квитків. Старий worker не перемагає нового.
- **Робота** — Відновлювати спробу через Payments. При decline запустити компенсації. За D6 серіалізувати видачу із закриттям і скасуванням сеансу. Поза вікном зафіксувати заборону видачі та потребу T028. За D8 надійно завершити використання GOLD після видачі.
- **Перевірка** — P-PG, E2E, MOCK.

## D · Чинна модель і факти

### T014 · Усунути вікно доступності прострочених балів

- [x] **P0 · L** · AC-05 · Залежить від T001.
- **Файли** — `S/loyalty.service.ts`, `S/loyalty-expiration.service.ts`, `S/admin-loyalty.service.ts`, `L/src/achievements/processors/achievements.processor.ts`, `L/src/prisma/profile-transaction.ts`, `LT/profile-batches.integration-spec.ts`, `LT/profile-concurrency.integration-spec.ts`.
- **Сценарій і результат** — ExpiryWithoutWorker — 200 балів після deadline дають доступні 0 у профілі, preview і debit. Нове надходження 25 залишає 25. Worker одночасно з новим записом дає один EXPIRE. Для невідомого строку перевірити обрану політику звірки.
- **Робота** — Виділити спільне правило для активного профілю. Читання повертає доступну суму, зміна під блокуванням проводить прострочення за потреби до нового ефекту. Не втрачати старий replay. За відсутності доведеного строку не переводити повернення у завершений стан без звірки. Перевірити всі надходження, включно з birthday, admin, achievement і поверненням.
- **Перевірка** — L-U, L-PG.

### T015 · Зробити річний перехід безпечним для повторів

- [x] **P1 · L** · AC-12 · Залежить від T001.
- **Файли** — `DB`, `S/loyalty.service.ts`, `S/admin-loyalty.service.ts`, `S/loyalty-expiration.service.ts`, `S/producers/loyalty-scheduler.producer.ts`, `S/processors/loyalty-queue.processor.ts`, `LT/profile-batches.integration-spec.ts`.
- **Сценарій і результат** — AnnualResetRetry — внесок 1 січня 00:02, job о 00:05, повтор і конкурентна покупка зберігають нові внески. Перевірити перезапуск посеред batch. Баланс не скидається.
- **Робота** — Додати до чинних лічильників період та умовний перехід під profile lock перед кожним внеском. Для чинної моделі запропоновано UTC. Ініціалізувати період до першого reset за доведеними даними. Запізнілий job старого року пропускає новіший період.
- **Перевірка** — L-PG.

### T016 · Надійно передавати нагадування про строк

- [x] **P1 · L+P** · AC-14 · Залежить від T026.
- **Файли** — `S/loyalty-expiration.service.ts`, `S/outbox-publisher.service.ts`, `DB`, `I/Messaging/Consumers/PointsExpiringConsumer.cs`, `I/Persistence/ApplicationDbContext.cs`, `LT/outbox-lease.integration-spec.ts`, `+PT/ExpiryNotificationTests.cs`, `+P/docs/notifications-integration.md`.
- **Сценарій і результат** — ExpiryDeliveryRetry — broker down, дві репліки, новий строк, втрата ACK і падіння після прийняття листа. Повтор події не створює іншого наміру. Перевірити результат згідно з можливостями поштового адаптера. Збій пошти не блокує checkout. Без lookup або дедуплікації зафіксувати допустиме вікно дубля.
- **Робота** — За D7 реалізувати outbox L і Notifications у P. Дедуплікувати notificationId та канал до ACK, обмежити повтори з backoff і fencing. Додати карантин, перевірку актуальності та ручний replay. Описати майбутні канали, згоду на маркетинг, локалізацію, окрему БД і передачу єдиного власника без запуску мікросервісу. SignalR місць лишається в P.
- **Перевірка** — L-PG, P-PG, MQ.

### T017 · Приймати склад TicketPurchased v2 без видачі досягнень

- [x] **P1 · P+L** · AC-10 · Залежить від T003.
- **Файли** — `O/Services/OrderReservationService.cs`, `O/EventHandlers/OrderPaidIntegrationEventHandler.cs`, `A/Orders/IntegrationEvents/NestJsTicketPurchasedEnvelope.cs`, `S/dto/ticked-purchased.dto.ts`, `S/loyalty.service.ts`, `S/consumers/ticket-purchased.consumer.ts`, `PT/OrderEventTicketAccessTests.cs`, `LT/profile-concurrency.integration-spec.ts`.
- **Сценарій і результат** — MixedVipPurchase — 0/2, 1/2, 2/2 VIP і 4 квитки різних класів проходять з P до L без втрати складу. Повтор не дублює факт. До completion цільових VIP/BULK немає.
- **Робота** — Зберегти класи місць при бронюванні, передати цілі ticketCount > 0 і 0 ≤ vipTicketCount ≤ ticketCount. Спочатку розгорнути читача L. Розрізняти версії й невідомий старий склад. Не змішувати legacy-ефекти з цільовим обліком.
- **Перевірка** — P-U, L-PG, MQ, E2E.

## E · Цільова модель

### T018 · Зафіксувати факт повного повернення і пасивний прийом

- [x] **P0 · P+L** · AC-04, AC-08 · Залежить від T011, T012, T026.
- **Файли** — `I/Services/PaidOrderCancellation.cs`, `I/Services/OrdinaryRefundAdmission.cs`, `I/Services/RefundOperationStore.cs`, `+A/Common/Contracts/RefundConfirmedV1.cs`, `+S/consumers/refund-confirmed.consumer.ts`, `L/src/loyalty/loyalty.module.ts`, `DB`, `PT/PaidCancellationPostgresTests.cs`, `+LT/refund-facts.integration-spec.ts`.
- **Сценарій і результат** — RefundFact — Approved/Pending/Unknown не публікують успіх. Відкат транзакції не лишає outbox. Повтор ідентичного факту нейтральний, конфлікт із тим самим ID ізолюється. Подія до purchase зберігається.
- **Робота** — За D3 реалізувати поля і маршрут RefundConfirmedV1. Закріпити єдиного власника для legacy cancellation чи нового refund. Доказ провайдера зберегти незалежно від фіналізації. Джерело та outbox записати з фінальним станом. L спочатку зберігає факт без руху балів. Для оформленої покупки після підтвердження повного повернення Orders окремо ініціює GOLD rollback. Перевірити повтор, зміну місяця і недоторканність нового резерву. Технічний шлях T028 виключити.
- **Перевірка** — P-PG, L-PG, MQ.

### T019 · Фіксувати умови винагороди до початку оплати

- [x] **P1 · P+L** · AC-11 · Залежить від T006, T007, T011, T017, T027.
- **Файли** — `PROTO`, `CO`, `O/EventHandlers/OrderPaidIntegrationEventHandler.cs`, `A/Orders/IntegrationEvents/NestJsTicketPurchasedEnvelope.cs`, `S/customer-facts.service.ts`, `S/loyalty-calculator.service.ts`, `+S/reward-snapshot.service.ts`, `DB`, `+LT/reward-snapshot.integration-spec.ts`.
- **Сценарій і результат** — FrozenReward — 23:59 → 00:02, повтор prepare, рівність deadline, перетин DST, зміна tier або тарифу, затримка та Unknown. При своєчасному start початкові умови незмінні, на межі без start потрібна нова підготовка.
- **Робота** — Додати підготовку фактичної спроби з незмінними snapshotId, policyVersion, fixedAt, startDeadline, tier, ставкою і birthday facts. Перехід start фіксується до мережі та змагається з release. За неясної придатності доказів повернути тимчасову помилку. Не підставляти now для історичних подій. Зв’язати 15-хвилинний startDeadline із захистом birthday та GOLD до charge. Перевірити чинність бронювання й межу StartTime незалежно від grace.
- **Перевірка** — L-PG, P-PG, RPC.

### T020 · Підготувати спільний облік джерел без перемикання

- [x] **P0 · L** · AC-05, AC-17 · Залежить від T005, T008, T014.
- **Файли** — `S/points-allocation.ts`, `DB`, `S/loyalty.service.ts`, `S/loyalty-expiration.service.ts`, `S/admin-loyalty.service.ts`, `L/src/achievements/processors/achievements.processor.ts`, `LT/checkout-debits.integration-spec.ts`, `LT/checkout-refunds.integration-spec.ts`, `LT/points-expiry.integration-spec.ts`.
- **Сценарій і результат** — SourceConservation — перевірити звичайне джерело, частково витрачене, прострочене без worker, повернуте до й після строку, повтор після 30 днів. Сума доступних частин відповідає preview і debit. Перемикання вимкнене.
- **Робота** — Перевірити наявність 52f5354 і сумісність передумов debit, refund та expiry ledger. Довести на окремих синтетичних джерелах єдиний cutoff, FEFO та видачу всіх типів надходжень. Додати перевірку проєкції за джерелами. Не відновлювати походження з одного старого числа. Підключити реальні шляхи checkout, повернення й expiry у вимкненому цільовому режимі. Звірити єдине 30-денне продовження та борг.
- **Перевірка** — L-PG.

### T021 · Зв’язати покупку і завершення сеансу з правом на винагороду

- [x] **P1 · L** · AC-10, AC-11, AC-12, AC-17 · Залежить від T015, T018, T019, T020.
- **Файли** — `S/session-completion.service.ts`, `S/customer-facts.service.ts`, `S/loyalty.service.ts`, `S/loyalty-calculator.service.ts`, `+S/purchase-reward.service.ts`, `DB`, `LT/session-completion.integration-spec.ts`, `+LT/reward-qualification.integration-spec.ts`, `L/src/achievements/processors/achievements.processor.ts`.
- **Сценарій і результат** — CompletionJoin — будь-який порядок customer, purchase, completion дає однаковий ledger. Дві покупки одного сеансу дають один visit. BRONZE, 200 грошима без промо дає 6. Перевірити mixed payment, річницю, 29 лютого і точний cutoff. VIP з GOLD і балами рахується, Premium ні. Два сеанси одного фільму незалежні. BULK для 3/4/5 → 0/1/1, 2+2 → 0, 4+4 → 2.
- **Робота** — Ввести у цільовому режимі унікальний внесок покупки і візит user/session. Застосувати правила § B, snapshot і персональний період. Дочекатися повних фактів. Вимкнути старе календарне обнулення для нової моделі. Нараховувати тільки після qualifying completion. Для VIP врахувати один внесок user/session за весь час, для BULK один за orderId з ≥4 квитками. Обидва косметичні.
- **Перевірка** — L-PG, MQ.

### T022 · Сторнувати тільки втрачені права та внески

- [x] **P0 · L+P** · AC-04, AC-10, AC-12 · Залежить від T018, T021.
- **Файли** — `S/purchase-reward.service.ts`, `S/points-allocation.ts`, `L/src/achievements/processors/achievements.processor.ts`, `DB`, `LT/refund-facts.integration-spec.ts`, `LT/reward-qualification.integration-spec.ts`, `PT/PaidCancellationPostgresTests.cs`.
- **Сценарій і результат** — RefundReversal — відшкодування до/після purchase і completion, запізнілий job, дві покупки одного сеансу. З 6 виданих і 4 витрачених без інших джерел сторнуються 2, борг 4. Наступні 5 лишають 1. Повтор без ефекту. Останній VIP повернуто, Standard іншої покупки зберігає візит. Відкликати тільки відповідний BULK. Відновлення використовує початкове право.
- **Робота** — Під profile lock перерахувати внесок початкового періоду, візит, grants і залежні achievements. Відкликати залишок, врахувати вже прострочене, погасити решту доступними балами й облікувати борг. Відновлення права пов’язати з тим самим entitlement. Не повторювати RefundPoints або GOLD із події.
- **Перевірка** — L-PG, MQ, E2E.

## F · Перевірка та випуск

### T023 · Обмежити історію і стабілізувати сторінки

- [x] **P2 · P+L** · AC-16 · Залежить від T004.
- **Файли** — `A/Loyalty/Queries/GetAdminUsersQuery.cs`, `O/Queries/GetMyOrders/GetMyOrdersQueryHandler.cs`, `S/admin-loyalty.service.ts`, `S/loyalty.service.ts`, `PT/OrderHandlersTests.cs`, `S/admin-pagination.spec.ts`, `+LT/pagination.integration-spec.ts`.
- **Сценарій і результат** — EqualSortPagination — 205 записів, сторінки 100/100/5, однаковий timestamp чи lifetimePoints, повний набір без повторів. Зіставити з еталонною вибіркою для комбінації email і tier. Перевірити обмеження SQL і RPC.
- **Робота** — Додати стабільний id після основного поля. Для історії узгодити версіонований курсор та ліміт. Для широкого пошуку читати ID частинами, зберегти глобальне сортування й точний total. Порівняти плани запитів до індексації, індекс лише за виміряної користі.
- **Перевірка** — P-PG, L-PG, RPC.

### T024 · Довести сценарії відмов на парі ревізій

- [x] **P0 · P+L** · AC-01, AC-02, AC-03, AC-04, AC-05, AC-07, AC-08, AC-09, AC-10, AC-11, AC-12, AC-13, AC-14, AC-15, AC-16 · Залежить від T002, T016, T023, T028, T029, T030.
- **Стан** — Локальне приймання на Platform 75f460c і Loyalty edce346 пройдено. Мігровано SPA 8b85021 та обидва тестові клієнти. Перевірено 400, повтор, 409, REC-01–15 і RUN-01–03. [Докази та межі](acceptance.md).
- **Файли** — `P/tests/checkout-e2e/run.mjs`, `+P/tests/checkout-e2e/recovery-probe.mjs`, `L/test/run-transports.mjs`, `L/test/run-rmq-transports.mjs`.
- **Сценарій і результат** — CrossServiceRecovery — пройти REC-01–REC-15 окремо від базового зрізу, зокрема повернення D6 поза 120 поверненнями S8. Додати результати ізольованих перевірок до звіту S15. Далі на ізольованій парі після наповнення T030 перевірити цілісність обох БД та виконати повний E2E. Сценарії — одночасні запити, втрачений ACK, outage, restart та перестановка подій. Порівняти ledger, ордер, квитки, refund, квоту, outbox і права. Контрольна серія з mock без залежності від PAY. Після міграції клієнтів перевірити на HTTP бронювання, обидва checkout та коригування. Без обов’язкового ключа або необхідного quoteId очікувати 400, при зміні параметрів під одним ключем — 409. Перевірити всі межі D6, зміну UTC-місяця, застарілі події, відмову пошти та відсутність подвійних ефектів.
- **Робота** — Розділити запуск для активної й цільової моделей. Для поточного режиму можна виконувати сценарії в міру готовності задач. Повний вихід вимагає всіх залежностей. Фіксувати реальний стан обох БД після кожного переривання і повтору, а також кількість підтверджених зовнішніх операцій.
- **Перевірка** — P-ALL, L-U, L-PG, RPC, MQ, E2E, MOCK.

### T025 · Оформити окремі рішення про готовність та відкат

- [x] **P0 · P+L** · AC-17 · Залежить від T024.
- **Стан** — [Рішення про готовність і відкат](acceptance.md) зафіксовано. Демо з Mock дозволено. Розгортання, реальні платежі й очищення наявних БД не дозволено.
- **Файли** — `P/docs/checkout-payment-decoupling.md`, `P/docs/booking-order-ticket-lifecycle.md`, `L/README.md`, `L/docs/profile-concurrency.md`, `L/docs/production-readiness.md`.
- **Сценарій і результат** — ActivationRehearsal — підтверджено єдиного записувача, поведінку старих операцій та шлях після першого нового запису. Вказані відкриті обмеження і власник звірки. Жодного автоматичного reset чи деплою.
- **Робота** — Оновити матрицю T001, перевірити D1–D8, повноту S1–S15 та відсутність ERROR за S15 для демо. Окремо оцінити демо й цільову економіку. До T031 реальні гроші вимкнені. Зафіксувати grace, версію економіки, шлях старих спроб, процедуру резервування та відкату. Після нових записів виправляти вперед. Очищення конкретної пари БД потребує окремого дозволу після реалізації, репетиції та перевірки копій.
- **Перевірка** — Статично, E2E.

## G · Додаткові залежності D1–D8

### T026 · Ввести перевірки сумісності D3

- [x] **P0 · P+L** · AC-17 · Залежить від T001.
- **Файли** — `PROTO`, `L/test/run-transports.mjs`, `L/test/run-rmq-transports.mjs`, `H/Controllers/OrdersController.cs`, `H/Controllers/AdminLoyaltyController.cs`.
- **Сценарій і результат** — ContractEvolution — несумісність із затвердженою базою зупиняє CI. Старі повідомлення підтримані, невідомі й конфліктні ізольовані без ефектів. Підготувати контрактні приклади 400/409 для T024. На цьому етапі перевіряти їх на тестових даних без залежності від реалізації маршрутів.
- **Робота** — Закріпити L як джерело proto, CI для копії P, buf lint/build/breaking та C#/TS round-trip. Описати /api, міграцію клієнтів і Idempotency-Key. Для контрактів подій ввести schemaVersion, eventId, карантин і replay. Перевіряти кожний наступний контракт цим набором.
- **Перевірка** — RPC, MQ, P-U.

### T027 · Перевіряти часові межі під блокуванням

- [x] **P0 · P** · AC-03, AC-15 · Залежить від T003, T007.
- **Файли** — `CO`, `O/Services/OrderReservationService.cs`, `I/Persistence/ApplicationDbContext.cs`, `PT/CheckoutAttemptPostgresTests.cs`.
- **Сценарій і результат** — SessionBoundary — до StartTime старт можливий, на межі вже ні. Для сеансу о 19:00 з EndTime пізніше 19:10:01 та grace 10 хвилин своєчасну оплату можна фіналізувати о 19:10:00. О 19:10:01 підтверджений успіх без видачі переходить до T028, Unknown лишається на звірці із захистом GOLD і балів. За 0 видача о 19:00 вже заборонена. Зміна 10 → 0 не змінює старої спроби після перезапуску. Перевірити наступну мить, точний EndTime, скасування та конкурентне завершення.
- **Робота** — Реалізувати D6. Єдиний порядок блокування з обробниками закриття й скасування. Зберігати час старту, версію і значення grace. У конфігурації P задати 10 хвилин. Перевірити приймання 0, 10 і 30 та відхилення −1 і 31. Не вмикати режим без заданого параметра.
- **Перевірка** — P-PG.

### T028 · Відновлювати технічне повернення без видачі

- [x] **P0 · P+L** · AC-02, AC-03, AC-08, AC-11 · Залежить від T013, T018, T019.
- **Файли** — `CO`, `I/Services/RefundOperationStore.cs`, `H/Services/CheckoutRecoveryWorker.cs`, `O/Queries/GetOrderStatus/GetOrderStatusQuery.cs`, `S/loyalty.service.ts`, `PT/CheckoutAttemptPostgresTests.cs`.
- **Сценарій і результат** — LateSuccess — втрачений ACK refund утримує резерви. Після lookup одне повернення і відновлення кожного ефекту, жодних винагород. Unknown, розбіжність суми або неповна історія видачі виключають автоматичне повернення. Конкурентний виконавець не дублює операцію.
- **Робота** — Застосувати всі передумови D6. Зафіксувати одного власника, показати статус клієнту та причину оператору. Повернути грошову частину до відновлення балів, GOLD і birthday. За нульової суми пропустити гроші. Виключити звичайні часові обмеження й події покупки.
- **Перевірка** — MOCK, P-PG, L-PG, E2E.

### T029 · Показати стан GOLD та обліковувати ручну компенсацію

- [x] **P0 · P+L** · AC-08, AC-13 · Залежить від T005, T011.
- **Файли** — `PROTO`, `H/Controllers/AdminLoyaltyController.cs`, `I/Services/GrpcLoyaltyService.cs`, `S/admin-loyalty.service.ts`, `DB`, `LT/admin-adjustment.integration-spec.ts`.
- **Сценарій і результат** — GoldCompensation — стара звірка не блокує новий місяць. Повтор одного рішення не дає балів двічі. Інший зміст конфліктує, без прав відмова. Квота і відновлення дебету незмінні.
- **Робота** — Зберегти goldUpgradeAvailable, додати всі причини D8 та окремий стан старих замовлень. Перевіряти повноваження і доказ втрати. Пов’язати унікальний compensationId з операцією, замовленням, автором, причиною та історією.
- **Перевірка** — RPC, L-PG, P-PG.

### T030 · Підготувати й відрепетирувати D5, дані C та процедуру A

- [x] **P0 · P+L** · AC-05, AC-07, AC-17 · Залежить від T022, T028, T032, T033, T034, T035, T036, T038, T039, T041, T042, T043, T044, T045, T046, T047, T048.
- **Стан** — Локальна репетиція на одноразових ресурсах. Дві чисті пари, перевірка відновлених копій і повторне наповнення. Недоступна БД блокує S15 без збереження еталона. На додатковій даті усунено відхилення 81 замість 80, проведено HTTP-звірку й повторний контроль журналу. Робочі БД не очищали.
- **Файли** — `P/tests/checkout-e2e/run.mjs`, `I/Services/OrdinaryRefundAdmission.cs`, `L/prisma/schema.prisma`, `S/loyalty-calculator.service.ts`, `+P/docs/economy-cutover.md`, `P/src/Tools/Cinema.DbUpdater/SeedOperations.cs`, `I/Migrations`, `L/prisma/migrations`.
- **Сценарій і результат** — CleanPair — два незалежні розгортання дають еквівалентні дані, коректні зв’язки та ledger. Перевірити мінімум 75 → 25, 49/50 за ліміту 50%, понад 10 → понад 60 хвилин, точні межі й незалежність D6. Старе завдання не змінює нові дані. Другий запуск наповнення на тій самій парі не додає записів або ефектів. Звичайний старт не очищає дані. Збій однієї БД блокує відкриття обох, перевірити відновлення пари.
- **Робота** — Підготувати масштабований профіль B для двох одноразових БД, гібридний каталог S1 за варіантом C і синтетичні операції D5. Відокремити імпорт від повторного наповнення. Версіонувати конфігурацію, маршрути читання, запису й jobs. На одноразовій парі пройти 15 правил D5. Зупинити сервіси та обробники, перевірити копії, очистити застарілі ресурси проєктів і обидві тестові БД. Застосувати збережені міграції EF Core та Prisma. Реалізувати окреме наповнення без перенесення старих даних, зі спільними ID й контрольним часом. Звірити джерела, нарахування та зв’язки з P. Передати набір для повного E2E у T024.
- **Перевірка** — P-PG, L-PG, E2E.

#### T030 · Приймання S1–S15

- [ ] Завантажити базовий набір S2 перед каталогом і розкладом. Звірити 19 жанрів, 12 початкових мов, коди країн за каталогом, 7 технологій та 3 категорії місць. Перевірити сталість ID й відсутність повторних зв’язків після другого запуску.
- [ ] Перевірити одну локацію, 5 залів і 600 справних місць за таблицею S3. Звірити 382 Standard, 145 Premium, 73 VIP, відсутність VIP у Classic, технології, ряди та проходи. Повтор зберігає координати й ID. Maintenance та другу локацію перевіряти окремо від базового набору.
- [ ] Звірити фактичні стани й операції GOLD з T044, включно з доказами компенсацій та зв’язками PAY. Кожен ефект у S10 врахувати один раз.
- [ ] За T045 звірити прогрес і кожну винагороду з історією. Повтор зберігає підсумки.
- [ ] За T046 звірити birthday, права, резерви, подарунки та бюджет за кожною річницею.
- [ ] За T047 підтвердити справність черги, фактичні локальні доставки й відсутність зовнішніх відправлень. Докази відмов додати в T024.
- [ ] Виконати RUN-01–RUN-03 за S15 через T048. Зіставити A до й після повтору без очищення, потім початкові зрізи A і B. Передати звіт і реєстр у T024.
- [ ] У S10 окремо показати базові операції й додаткову історію за наявності. Вилучити зі статистики деталізацію джерел та ізольовані тести. Пояснити відхилення від орієнтира.
- [ ] Після T043 повторити звірку T042 за S9. Перевірити десять станів S6 й облік усіх клієнтів. У T024 пройти переходи без зміни базового зрізу.
- [ ] Виконати звірку S8. Перевірити 1 430 замовлень зі спробами, 1 320 підтверджених P, 120 повернень із них, 100 відмов і точний перелік 10 PAY. Додати звіт T041. При незапланованій фінансовій розбіжності завершити з помилкою.
- [ ] Зіставити базовий зріз S7 зі звітом за станами, категоріями, розмірами замовлень і рівнями. Врахувати тимчасові сценарії в межах цільових 2 000 замовлень і 4 500 записів квитків. Передати реєстр DEMO-01–DEMO-20 у T024.
- [ ] Створити 100 клієнтів, 5 службових акаунтів і 100 профілів L. Звірити давність реєстрації, дати народження 80/20 і фактичні рівні після бізнес-операцій. Вивести розбіжності без прямого редагування рівнів. Перевірити повтор після зміни пароля, заборону демо в Production та ізоляцію повідомлень.
- [ ] Відтворити графік S5 за контрольною датою та seed. Звірити 700/25/275, частки форматів, мов і подій, пояснити відхилення. Повтор не дублює сеанси. Історичні покази не відкривають продажів і не породжують повторних ефектів.
- [ ] Завантажити 24 базові ціни S4 і надбавки 3D +40, прем’єра +50, спеціальний показ +70 грн. Повтор не дублює версію. Для T024 підготувати суботній показ 3D о 19:00, прем’єру, чотири місця й профіль GOLD з 600 балами.
- [ ] Перевірити 15 правил S1. Серед реальних фільмів очікувати 20 Active, 10 ComingSoon і 15 Archived. Додати 5 тестових із чинними статусами. Після повтору — рівно 50 фільмів з тими самими ID.
- [ ] Перевірити українські назви, оригінали за підтримки моделі, жанри, тривалість, вікові категорії, доступні формати, постери та відображення за відсутності необов’язкових матеріалів.
- [ ] У T024 перевірити історичні замовлення для архіву, правила продажу прем’єр і граничні випадки. Зіставити фактичні обсяги P і L з таблицею B. Перевірити зміну масштабу без порушення зв’язків і штучного створення транзакцій.

## H · Допуск реальних платежів

### T031 · Підключити реального провайдера окремим етапом

- [ ] **P0 · P** · AC-03, AC-17 · Залежить від T012, T025.
- **Файли** — `P/docs/payment-provider-integration.md`, `I/ConfigureInfrastructureServices.cs`, `PT/PaymentAdapterContractTests.cs`.
- **Сценарій і результат** — ProviderSandbox — той самий набір контрактних тестів усіх п’яти операцій, що в MOCK, плюс відхилення недійсного підпису, повтор callback, пізня відповідь, перевірка строків ключів і lookup обох операцій. Без доказів реальні платежі вимкнені.
- **Робота** — Інтегратор обирає провайдера, перевіряє звірку обох операцій після втрати першої відповіді, підключає адаптер через DI без змін правил Orders чи L і без доступу до їхніх таблиць. Реалізує SDK/API, автентифікацію, секрети через конфігурацію, підписані webhook, 3DS/redirect і мапінг статусів. Адаптер можна готувати після T012. Після T025 разом пройти PAY й отримати окреме підтвердження готовності перед увімкненням реальних платежів.
- **Перевірка** — PAY, E2E.

## I · Довідники CinemaPlatform

### T032 · Реалізувати довідники S2 і перевірку формату сеансу

- [x] **P1 · P** · AC-17 · Залежить від T026.
- **Файли** — `P/src/Modules/Catalog`, `P/src/Modules/Scheduling`, `I/Persistence/ApplicationDbContext.cs`, `I/Migrations`, `H/Controllers`, `P/tests`.
- **Сценарій і результат** — фільм з двома країнами і жанрами, сеанси з різними мовами та з субтитрами й без них. У залі 2D/3D обидва формати дозволені. Для залу 2D відхилити 3D. Відхилити аудіо або проєкцію як формат. Зміна залу чи обладнання не залишає несумісного запланованого сеансу. Перевірити відмінність null від 0+ і сумісність старих клієнтів.
- **Робота** — реалізувати 20 правил S2. Додати міграції EF Core, зв’язки й обмеження унікальності, оновити DTO, API та серверну валідацію за D3. Зберегти наявні жанри, технології, категорії місць і семантику D4/D8. Не копіювати довідники в L.
- **Перевірка** — P-ALL з інтеграційними тестами Catalog і Scheduling на ізольованому PostgreSQL. Перевірити порожню та попередню схеми. Повторне наповнення перевіряється у T030.

### T033 · Реалізувати S3, зали й доступність у межах сеансу

- [x] **P1 · P** · AC-15, AC-17 · Залежить від T017, T032.
- **Файли** — `P/src/Modules/Scheduling/Cinema.Scheduling.Domain/Entities`, `P/src/Modules/Scheduling/Cinema.Scheduling.Domain/Services/SeatLayoutService.cs`, `P/src/Modules/Scheduling/Cinema.Scheduling.Application`, `P/src/Modules/Scheduling/Cinema.Scheduling.Infrastructure`, `O/Services/OrderReservationService.cs`, `I/Persistence/ApplicationDbContext.cs`, `I/Migrations`, `P/tests`.
- **Сценарій і результат** — однакова назва у двох кінотеатрах дозволена, дубль в одному відхилено. Проходи зберігають нумерацію. У залі з 180 місць два на обслуговуванні залишають 178 справних, ще 53 різні зайняті на одному сеансі залишають 125 доступних, на іншому без бронювань і блокувань — 178. Перевірити конкурентне бронювання, зміну стану й категорії, незмінність квитків, VIP після GOLD та сумісність старих клієнтів.
- **Робота** — виконати 25 правил S3. Додати Cinema, прив’язку залів, міграції, унікальні обмеження й оновлення API за D3. Розділити фізичний стан, місткість і доступність на сеансі. Перевірити використання SeatStatus.Reserved до зміни. Підтримати схеми з проходами без фіктивних крісел.
- **Перевірка** — P-ALL з інтеграційними тестами Scheduling та Orders на ізольованому PostgreSQL. Базовий набір перевірити у T030, міжсервісні факти у T024.

## J · Ціноутворення

### T034 · Реалізувати S4, гібридні тарифи C та GOLD B

- [x] **P0 · P+L** · AC-07, AC-08 · Залежить від T006, T011, T033.
- **Файли** — `I/Services/PriceCalculator.cs`, `P/src/Modules/Scheduling/Cinema.Scheduling.Domain/Entities/PricingItem.cs`, `O/Services/OrderReservationService.cs`, `O/Orders/Services/GoldUpgradePricingService.cs`, `CO`, `I/Migrations`, `S/loyalty-calculator.service.ts`, `PT`, `LT`.
- **Сценарій і результат** — перевірити всі рядки таблиці S4, межі 06:00, 12:00, 18:00, 23:00, перехід дня й тижня, часовий пояс, конфлікт, відсутність Standard, однакову вигоду двох VIP та зміну версії після бронювання. Перевірити нуль, нижню межу, перевищення ліміту, заборону балів, обидва режими D5 та точність розподілу. У T024 відтворити 1 700 − 170 − 600 = 930 грн і 69 балів за прем’єру S4 (окремий приклад без промомножника — 46 балів), перевірити внески D4 та сторнування.
- **Робота** — виконати 35 правил S4. Версіонувати тарифи, зберігати розрахунок квитка й порівняльну базу Standard. Вилучити підстановку мінімальної ціни для GOLD. Перевіряти вибір балів і повторне погодження D1. Зміни API та міграції виконати за D3. Звірити грошову базу з L без дублювання тарифів.
- **Перевірка** — P-U, P-PG, L-U, RPC. Повний сценарій цільової економіки у T024 після T030.

## K · Сеанси

### T035 · Розклад S5, зайнятість залу та продажі

- [x] **P0 · P** · AC-15, AC-17 · Залежить від T027, T034.
- **Файли** — `P/src/Modules/Scheduling/Cinema.Scheduling.Domain/Entities/Session.cs`, `P/src/Modules/Scheduling/Cinema.Scheduling.Application/Services/SessionSchedulingService.cs`, `P/src/Modules/Scheduling/Cinema.Scheduling.Application/Sessions`, `O/Services/OrderReservationService.cs`, `I/Migrations`, `P/tests`.
- **Сценарій і результат** — 18:00 + 10 + 120 хв дає EndTime 20:10, зал доступний з 20:25. Дві конкурентні спроби зайняти один інтервал дають один запис. Перевірити перехід доби й сезонного часу, ручне відкриття, 14/30 днів, ComingSoon, Archived, тимчасовий нуль доступних місць, SoldOut і перенесення зі зобов’язаннями.
- **Робота** — виконати п. 1–28 S5. Розділити межі часу, впровадити статуси за D3, захист зайнятості в БД, спільну валідацію для генератора й ручного шляху, перевірки продажу незалежно від затримки обробника.
- **Перевірка** — P-ALL, P-PG. Генерація базового набору у T030.

### T036 · Переривання, скасування, масові повернення та завершення S5

- [x] **P0 · P+L** · AC-03, AC-04, AC-12 · Залежить від T016, T022, T028, T035.
- **Файли** — `P/src/Modules/Scheduling`, `P/src/Modules/Tickets/Cinema.Tickets.Domain/Entities/Ticket.cs`, `I/Services/PaidOrderCancellation.cs`, `I/Services/RefundOperationStore.cs`, `I/Services/SessionCompletionService.cs`, `S/session-completion.service.ts`, `PT`, `LT`. Наявність реалізацій завершення на цільових ревізіях перевірити за T001.
- **Сценарій і результат** — Interrupted на межі завершення, перезапуск, відновлення з конфліктом наступного показу, остаточне скасування, замовлення з Valid та Used, Unknown, повтор refund і збій одного із замовлень. Повтор завершення після відновлення дає один факт. При скасуванні немає винагород, втрачених доказів входу або подвійних виплат.
- **Робота** — виконати п. 29–35 S5. Реалізувати журнал інцидентів, умовні переходи, обробку за замовленням, контроль прогресу, D7 і атомарний SessionCompleted. Врахувати обмеження MarkAsRefunded для Used за S5.1. Звірити період за completedAtUtc при запізнілій доставці.
- **Перевірка** — P-PG, L-PG, MQ, MOCK, E2E.

## L · Акаунти, доступ і профілі S6

### T037 · Реалізувати п’ять ролей та матрицю доступу S6

- [x] **P0 · P** · AC-13, AC-17 · Залежить від T005, T026, T033.
- **Файли** — `A/Common/Constants/Roles.cs`, `I/Seed/IdentitySeeder.cs`, `I/Persistence/ApplicationDbContextInitializer.cs`, `I/Services/IdentityService.cs`, `I/Services/UserService.cs`, `H/Controllers`, `I/Migrations`, `P/tests`.
- **Сценарій і результат** — перевірити дозволи і відмови матриці, доступ до іншої локації, власника замовлення, поєднання службової ролі з User, відсутність додаткових прав у GOLD, аудит коригувань і зміни ролі. Два контролери сканують один квиток, підтверджено один вхід.
- **Робота** — додати ролі й політики Identity, прив’язки до Cinema та перевірки операцій. Узгодити наявні поля профілю й початкове створення ролей. Заборонити демонстраційні акаунти в Production на всіх шляхах наповнення.
- **Перевірка** — P-ALL, P-PG.

### T038 · Узгодити реєстрацію, Customer Facts і профілі S6

- [x] **P0 · P+L** · AC-09, AC-17 · Залежить від T037.
- **Файли** — `I/Services/IdentityService.cs`, `A/Account/Queries/GetProfile/GetProfileQueryHandler.cs`, `S/customer-facts.service.ts`, `S/loyalty.service.ts`, `S/admin-loyalty.service.ts`, `DB`, `LT`, `P/tests`.
- **Сценарій і результат** — недоступні брокер або L, повтор і перестановка фактів, конфлікт, зміна email, наявний профіль із балансом, відвідування профілю службовим акаунтом. Перевірити один клієнтський профіль на UUID, збереження балансу й відсутність профілів суто службових акаунтів.
- **Робота** — перевірити призначення ролі при реєстрації, атомарність outbox, ідемпотентне приймання фактів, кореляцію та карантин. Обмежити передачу персональних даних за S6. Звірити обидва шляхи читання профілю та балансу й відображення tier.
- **Перевірка** — P-PG, L-PG, RPC, MQ. Наскрізна перевірка після T030 у T024.

## M · Замовлення та квитки S7

### T039 · Підготувати генератор C, концентровану заповненість B та реєстр сценаріїв

- [x] **P1 · P+L** · AC-15, AC-17 · Залежить від T012, T036, T038.
- **Докази S7** — `check-demo.mjs`, `reconcile-demo.mjs` і S15 перевірили реєстр DEMO-01–20, 2 000 замовлень, 4 500 квитків, доступність, 1 320 подій купівлі, візити, списання, GOLD та повернення. Два прогони з однаковими параметрами дали побайтово однакові бізнес-факти. На копії DEMO-07 після TTL створено нове бронювання, повтор зберіг його ID. `Demo17_copy_admits_exactly_once_on_session_day` підтвердив один вхід із двох конкурентних сканувань і відмову при повторі.
- **Файли** — `P/src/Tools/Cinema.DbUpdater/SeedOperations.cs`, `O/Services/OrderReservationService.cs`, `CO`, `P/tests/checkout-e2e/run.mjs`, `PT`, `LT`, `P/docs/economy-cutover.md`.
- **Сценарій і результат** — повтор з тим самим seed і датою зберігає ID, фінансові ефекти та реєстр. Перевірити всі 20 сценаріїв S7, включно з фактичною доступністю, повторним скануванням, BULK, GOLD, повними поверненнями та станами без права входу. Перевірити повторну підготовку до і після завершення TTL.
- **Робота** — реалізувати 20 правил S7 через бізнес-операції та ізольований mock. Додати окрему команду підготовки тимчасових сценаріїв і реєстр без секретів. Підготувати звіт цільових та фактичних розподілів із поясненням відхилень. Не змінювати сторонні дані.
- **Перевірка** — P-PG, L-PG, MOCK, MQ. Повний прогін через T030 і T024.

## N · Демонстраційні платежі S8

### T040 · Підготувати керований імітатор C та окрему сторінку B

- [x] **P0 · P** · AC-03, AC-17 · Залежить від T012.
- **Файли** — `I/Services/MockPaymentService.cs`, `I/ConfigureInfrastructureServices.cs`, `PT/PaymentAdapterContractTests.cs`, `P/docs/payment-provider-integration.md`. Розташування нової сторінки та команд визначити в межах імітатора T012.
- **Сценарій і результат** — повторна підготовка спроби, втрата відповіді після commit, відкладене рішення, повтор webhook, відновлення імітатора. Перевірити неможливість вибору результату через checkout та недоступність демонстраційних маршрутів і команд у Production.
- **Робота** — спочатку реалізувати керування сценаріями й збереження стану за S8, перевірити MOCK. Далі підготувати окрему демонстраційну сторінку redirect і 3D Secure із синтетичним засобом оплати. Перевірити підтвердження, скасування, відхилення, оновлення, видимість позначки Demo та відсутність полів реальних платіжних даних.
- **Перевірка** — P-U, MOCK, E2E.

### T041 · Підготувати PAY, автоматизувати REC та звірити фінансові ефекти

- [x] **P0 · P+L** · AC-03, AC-04, AC-17 · Залежить від T039, T040.
- **Докази S8** — VAL-18, PAY-01–10, 15 груп REC (19 тестів), 18 транспортних перевірок. Звірено 1 430 спроб, 1 320 успішних оплат, 120 грошових повернень, 248 списань, 25 відновлень і 4 резерви GOLD основного зрізу. На копії PAY-06 lookup і повтор webhook дали одну оплату, два чинні квитки й одну подію. Зміна суми повернення заблокувала звірку. Процедура в `P/docs/economy-cutover.md`. Додаткові історичні застосування GOLD належать S11.
- **Файли** — `P/tests/checkout-e2e/run.mjs`, `P/tests/checkout-e2e/recovery-probe.mjs`, `P/src/Tools/Cinema.DbUpdater/SeedOperations.cs`, `PT`, `LT`.
- **Сценарій і результат** — усі 10 PAY належать набору S7. Усі 15 REC проходять на ізольованих даних. Навмисна розбіжність контрольного прикладу зупиняє приймання. PAY-06 показує очікувану різницю між станом P та імітатора до lookup й один фінальний ефект після нього.
- **Робота** — підготувати розподіли S8 з перевіркою доступності GOLD і балів, зв’язок з реєстром S7 та автоматичний фінансовий звіт за планом. Перевірити 20 правил S8, відмови, компенсації, перезапуски та незмінність базового набору.
- **Перевірка** — MOCK, P-PG, L-PG, MQ, E2E. Повний звіт при T030, регресійний прогін у T024.

## O · Стан профілів S9

T042 і T043 формують спільну основу. T044–T047 виконуються незалежно на ізольованих даних після T043. Жоден із цих прогонів не змінює базові підсумки. Для T048 потрібні всі чотири результати. Навантажувальні дані не входять у приймання.

### T042 · Підготувати керовану історію та автоматичну звірку профілів

- [x] **P1 · P+L** · AC-05, AC-12, AC-17 · Залежить від T020, T021, T022, T038, T041.
- **Поточний зріз** — `demo:replay` і `reconcile-demo.mjs` звірили 100 профілів за джерелами, журналом, правами та кваліфікаційними періодами. Усі 10 станів S6 збігаються. Доступно 10 936 балів, прострочено 150, борг 50. У `financial-check.json` немає розбіжностей. Повний прогін T030 залишається окремим.
- **Файли** — `P/tests/checkout-e2e/reconcile-demo.mjs`, `P/tests/checkout-e2e/s15-validator.mjs`, `P/src/Tools/Cinema.DbUpdater/DemoDataGenerator.cs`, `P/src/Tools/Cinema.DbUpdater/S6AccountSpec.cs`, `L/src/tools/replay-demo.ts`, `DB`, `LT`, `P/docs/economy-cutover.md`.
- **Сценарій і результат** — звірити 100 профілів за фактами, окремо показати відповідність десяти станам S6, зокрема debt і mixed. В ізоляції перевірити межі балансів, обидва способи підвищення та персональний рік.
- **Робота** — підготувати перевірки S9. Розрізняти відсутній контрольний стан, помилку обліку й дозволене відхилення. Остаточно підтвердити стани після T043 у T030. Узгодити сценарії з генераторами T039 і T041 до прогону T030. Звірити кожний показник за первісними фактами й джерелами, сформувати деталізацію та підсумки за планом. Заборонити підгонку балансів, досягнень або рівнів прямим записом.
- **Перевірка** — L-U, L-PG, RPC, MQ, E2E. Повний звіт у T030 та контрольні переходи у T024.

## P · Історія балів S10

### T043 · Відтворити рухи, джерела, відновлення та бонусний борг

- [x] **P1 · P+L** · AC-05, AC-16 · Залежить від T020, T022, T023, T042.
- **Файли** — `P/tests/checkout-e2e/reconcile-demo.mjs`, `A/Account/Queries/GetLoyaltyTransactions/GetLoyaltyTransactionsQuery.cs`, `I/Services/GrpcLoyaltyService.cs`, `L/src/tools/replay-demo.ts`, `S/loyalty.service.ts`, `S/points-allocation.ts`, `DB`, `LT`.
- **Поточний зріз** — Для seed `20260401` на `2026-12-28T19:57:07Z` отримано 1 001 ненульовий рух. З них 952 за основними замовленнями, 27 за 25 архівними та 22 без замовлення. До орієнтира 3 200 не додавали штучних рухів, ізольованих перевірок і повторів. Звірено 279 списань на 7 287 балів, 25 відновлень на 625 балів та 4 резерви GOLD. Повтор не змінив фінансові підсумки.
- **Сценарій і результат** — EARN-01–EARN-10 і REST-01–REST-06 за S10, списання 150 з двох джерел одним рухом, шість меж expiring, expired з нульовим залишком і debt з боргом 50 та його ізольованим погашенням. Перевірити всі 10 довжин історії S10 і відсутність службових даних у клієнтській відповіді.
- **Робота** — реалізувати 20 правил S10. Додати лише історію, потрібну для станів S6. Підготувати клієнтські описи та звірку фактичних рухів за категоріями. В ізоляції перевірити всі типи адміністративних операцій. Зберегти первісні факти в P, виключити подвійне нарахування промо і повторні ефекти. Звірити контрольні результати T034 і T042.
- **Перевірка** — L-U, L-PG, RPC, MQ, E2E. Повний зріз у T030, ізольовані сценарії в T024.

## Q · Місячні квоти S11

### T044 · Звірити стани GOLD, історію та ручні компенсації B

- [x] **P1 · P+L** · AC-08, AC-13 · Залежить від T011, T029, T034, T043.
- **Стан** — S4 і D8 перевірено на рівні розрахунку, замовлення, PostgreSQL, gRPC та HTTP. GOLD-08–10 охоплює окремий тест двох конкурентних замовлень із повтором. Обидва результати GOLD-17, зниження рівня, втрата відповіді й компенсації 50/80/160/170 перевірено ізольовано. VAL-12 підтвердив 2 знижки на 300 грн і утримання PAY-05/PAY-09. Відхилення від 30 використань і 10 повернень зафіксовано як WARNING.
- **Файли** — `CO`, `O/Orders/Services/GoldUpgradePricingService.cs`, `A/Account/Queries/GetProfile/GetProfileQueryHandler.cs`, `S/loyalty.service.ts`, `S/admin-loyalty.service.ts`, `DB`, `PT`, `LT`, `P/tests/checkout-e2e/run.mjs`.
- **Сценарій і результат** — GOLD-01–GOLD-20, включно з обома результатами GOLD-17, зміною рівня, повтором компенсації, браком доказів і використанням відновленої квоти. Перевірити локальне відображення зміни місяця та фактичний стан замовлення для кожної причини D8.
- **Робота** — виконати 15 правил S11. Звірити права за S6, PAY-05, PAY-09 і фактичні місячні підсумки. Решту станів перевірити ізольовано. Зв’язати розрахунок фактичної втрати з T029 і журналом S10. Не додавати повторних виплат. Розбіжності інваріантів блокують приймання.
- **Перевірка** — P-PG, L-PG, RPC, MOCK, E2E. Звіт у T030, ізольовані прогони у T024.

## R · Досягнення S12

### T045 · Відтворити каталог, прогрес і винагороди C

- [x] **P1 · P+L** · AC-04, AC-10, AC-12 · Залежить від T021, T022, T043.
- **Стан** — Перевірено 12 порогів на історії з 50 сеансів, змішані покупки з 69 балами, відкликання та відновлення без дубля. VAL-10, VAL-11, VAL-14 підтвердили 1200 проєкцій, 18 винагород і 675 балів. Окремий негативний тест відхиляє повтор винагороди.
- **Файли** — генератор T043, `DB`, `L/src/achievements/processors/achievements.processor.ts`, тести T021 і T022.
- **Сценарій і результат** — звірити фактичний прогрес усіх клієнтів. У тестах пройти всі пороги й приклади S12. Звірити кількості відкриттів за кодами й дати за історією. Перевірити нуль винагород для косметичних досягнень, відсутність прогресу службових акаунтів та 69 балів у mixed після прем’єри.
- **Робота** — виконати 20 правил S12. Порівняти джерела усіх фактичних винагород із журналом S10. Перевірити повтор генерації, дублікати подій, повернення й відновлення того самого права без повторної видачі.
- **Перевірка** — P-PG, L-PG, RPC, E2E. Базові підсумки в T030, ізольовані переходи в T024.

## S · Дні народження S13

### T046 · Відтворити календар, подарунки й бюджет за варіантом C

- [x] **P1 · P+L** · AC-04, AC-05, AC-11 · Залежить від T019, T021, T022, T043.
- **Стан** — Перевірено S13 на PostgreSQL, включно з межами дня, 29 лютого, 30 днями, виправленням дати, паралельними резервами, невизначеною оплатою та поверненнями. Баланси 120 → 177 і 65 → 89. Чотири стани доступні через API профілю. На базовому зрізі 80 дат, один резерв на 72 бали з 100 і жодної завершеної видачі. Видачі перевірено ізольовано.
- **Файли** — генератори T038, T041 і T043, `S/customer-facts.service.ts`, `S/loyalty-calculator.service.ts`, `+S/reward-snapshot.service.ts`, `DB`, тести T019 і T021–T022.
- **Сценарій і результат** — перевірити BDAY-01–BDAY-20. Після ізольованих покупок birthday має 177, birthday-used має 89. Початкові стани тестів — 120 і 65 відповідно. У демо обов’язковий birthday зі 120 балами.
- **Робота** — виконати 20 правил S13. Зіставити кожну видачу з річницею, доказами права, резервом, оплатою, завершенням і журналом. Перевірити паралельні покупки, повтор події, перехід через північ, виправлення дати й повернення. Не дублювати рухи чи платежі.
- **Перевірка** — P-PG, L-PG, RPC, MOCK, E2E. Базові підсумки в T030, ізольовані сценарії в T024.

## T · Сповіщення S14

### T047 · Перевірити доставку нагадувань у Mailpit і відновлення після відмов

- [x] **P1 · L+P** · AC-14 · Залежить від T016, T043.
- **Стан** — У режимі цільової економіки перевірено шлях через RabbitMQ до Mailpit, суму 40 з 300, справжнє списання 40 за призупиненого споживача та пропуск при залишку 260 із причиною. NOT-12 охоплено заміною групи джерел за того самого строку. Повтори, відновлення брокера, карантин, ручний повтор, втрата оренди й точна межа строку перевірені окремо. Для NOT-14 зберігається задокументований ризик фізичного дубля SMTP.
- **Файли** — локальна конфігурація контейнерів і SMTP, генератор T043, `LT/outbox-lease.integration-spec.ts`, `+PT/ExpiryNotificationTests.cs`, `+P/docs/notifications-integration.md`.
- **Сценарій і результат** — пройти NOT-01–NOT-15. Перевірити лист для expiring при балансі 300 і пропуск після витрати 40 до повтору. Розрізнити повтор логічного наміру й можливий дубль листа після втрати підтвердження.
- **Робота** — виконати 20 правил S14 за варіантами C і B. Звірити шлях L → outbox → RabbitMQ → Notifications у P → Mailpit. Перевірити кожний стан S14 без квот за кількістю випадків. Ізолювати керовані відмови, перевірити відновлення, задокументувати 12 майбутніх категорій без запуску нових каналів.
- **Перевірка** — L-PG, P-PG, RabbitMQ, Mailpit, E2E. У T030 врахувати звіт за контрольними випадками, у T024 перевірити повтори, конкуренцію й відмови.

## U · Приймання обох БД S15

### T048 · Підготувати спільну перевірку C і звіти C

- [x] **P0 · P+L** · AC-05, AC-07, AC-17 · Залежить від T044, T045, T046, T047.
- **Стан** — На парі 9824820 / 2c4f3d7 виконано RUN-01–03 з доказами Mailpit, 20 сценаріями, 10 контрольними і 5 службовими акаунтами в JSON та HTML. RUN-01 фіксує еталон. RUN-02 і RUN-03 мають по 28 PASS, 3 WARNING та 0 ERROR. Негативні перевірки охопили пропуски, дубль винагороди, неповні профілі, тайм-аут, невірний доказ і збереження попереднього еталона. Підсумковий допуск окремо в T025.
- **Файли** — інструменти наповнення T030, `P/tests/checkout-e2e/run.mjs`, реєстр T039, перевірки T041–T047, `+P/docs/economy-cutover.md`.
- **Сценарій і результат** — за 20 правилами S15 підготувати VAL-01–VAL-20 і порівняння RUN-01–RUN-03. Перевірити на ізольованих вхідних даних дубль винагороди, допустиме відхилення, пропущену перевірку, тайм-аут та очікуваний Unknown. Лише дозволене відхилення дає WARNING, очікуваний стан проходить перевірку, решта помилок блокують готовність.
- **Робота** — незалежно перерахувати контрольні значення S1–S14 без виправлення БД. Застосувати ERROR, WARNING та INFO за S15. Перевірити окремо неповний контрольний профіль і коректну історію меншого обсягу. Зберегти параметри відтворення, зв’язки й докази. Сформувати консольне резюме, JSON і HTML з реєстром, перевірити однакові підсумки та відсутність секретів.
- **Перевірка** — P-PG, L-PG, RPC, MQ, MOCK, E2E. Прогони виконує T030, ізольовані докази додає T024, остаточне рішення про демо належить T025.


<a id="wave-45"></a>

## Wave 4.5 — стабілізація перед Wave 5

Позначати виконання після позитивної та негативної перевірки. Посилання T вказують на пов’язані задачі.

### 4.5.1 · CI та контракти

- [x] **F001** (T026) — Синхронізувати SHA-256 proto в CI обох репозиторіїв. Перевірити обидві копії з LF і відхилення зміненої копії.
- [x] **F002** (T016) — Перевіряти transactional outbox на 501 профілі. Повтор не додає записів, виключені профілі не змінюються.
- [x] **F003** (T026, T009, T029) — Перевірити двійкові запити і відповіді ResolveCheckoutDebit та CompensateGoldLoss у C# та через proto-loader.

### 4.5.2 · Єдиний платіжний адаптер

- [x] **F004** (T012, T013) — Перевести checkout, cancellation і recovery на IPaymentProviderAdapter. Після втрати відповіді lookup знаходить операцію за тим самим ключем.
- [x] **F005** (T012, T031) — Заборонити неявний Mock у Production. Перевірити порожню, невідому та непідключену конфігурації і явний тестовий режим.
- [x] **F006** (T012, T028) — За нульової грошової суми не викликати провайдера. Відсутня або від’ємна сума не означає нуль.
- [x] **F007** (T012) — Заборонити другий повний refund одного платежу під іншим ключем у Mock. Перевірити паралельність і повтор першого ключа.

### 4.5.3 · Checkout, D6 та відновлення

- [x] **F008** (T006, T007) — Повертати первісний результат кожної закритої спроби. Зміна параметрів дає 409, повтор не створює нової спроби.
- [x] **F009** (T009, T013) — Зберігати Declined і обов’язок компенсації атомарно. Перезапуск після відмови не губить дебет.
- [x] **F010** (T009, T011) — Звільняти GOLD після доведеного закриття або повернення невизначеного дебету. За Unknown зберігати резерв.
- [x] **F011** (T027) — Перевіряти D6 перед dispatch, після відновлення і при видачі. Покрити StartTime, точну межу grace, EndTime, відсутній та скасований сеанс.
- [x] **F012** (T028) — Продовжувати technical refund після збою на кожному кроці, включно з TechnicalRefunded. Перевіряти суму, валюту та ID. Перед повторним створенням довести відсутність операції.
- [x] **F013** (T009, T013, T028) — Додати backoff, справедливий відбір і ручну звірку. Перевірити 101+ операцій та двох виконавців.

### 4.5.4 · Loyalty та облік

- [x] **F014** (T017) — Для TicketPurchased v2 вимагати повний snapshot і sessionId. Перевірити legacy, VIP, BULK та канонічний fingerprint без подвійних ефектів.
- [x] **F015** (T018) — Уніфікувати точність RefundConfirmed для чисел і рядків. Відхиляти зайві десяткові знаки та втрату точності.
- [x] **F016** (T014, T015) — Перевести календарні обчислення на UTC. Перевірити високосний рік, різні часові пояси, нову БД і невизначений statsYear.
- [x] **F017** (T029) — Вимагати доказ технічної втрати GOLD та узгоджені ID. Відхиляти звичайне успішне використання, повтор не додає винагороди.

### 4.5.5 · Сповіщення, API та перевірка

- [x] **F018** (T016) — Атомарно захоплювати доставку і перевіряти власника при записі результату. Перевірити дві репліки, прострочену оренду та зміну строку балансу.
- [x] **F019** (T005, T023) — Виправити pagination, cursor, HTTP-помилки та перевірку адміністратора. Перевірити 205 замовлень з однаковим часом, 500+ користувачів і некоректні ticks на PostgreSQL.
- [x] **F020** (T009, T012, T016, T024) — Перевірити доступність і авторизацію recovery, webhook та ручного повтору. Прогнати міжпроєктні сценарії з PostgreSQL, Redis, RabbitMQ та gRPC, провести повторне рев’ю.

## Convergence · фінальна перевірка

- [x] **C001** (P0 · D1.2, AC-08) — Після остаточної відмови GOLD показати пропозицію без GOLD для того самого бронювання. Перевірити явне підтвердження та відсутність повторного GOLD.
- [x] **C002** (P0 · D1.1, AC-07) — Після зміни ціни зберегти orderId та місця, показати нову суму й вимагати нового підтвердження. Перевірити новий ключ і єдину оплату.
- [x] **C003** (P1 · D3, AC-15) — З кабінету продовжити оплату чинного Pending або скасувати його. Перевірити прострочення, блокування невизначених операцій та появу квитка.
- [x] **C004** (P1) — Додати регресійні тести відновлення checkout та виміряти охоплення фронтенду з урахуванням файлів поза звітом Bun.
- [x] **C005** (P2 · S15) — Повторно звірити S6-TIERS, S10-VOLUME і S11-USAGE. Визначити причини відхилень і відокремити цільові орієнтири від обов’язкових інваріантів без штучних операцій.

**Приймання Convergence на ізольованому стенді**

- C001–C003. У Chrome з Mock перевірено відмову GOLD під час конкуренції за квоту, зміну тарифу зі 160 до 170 грн, оновлення пропозиції після спливу строку, продовження оплати з кабінету після перезавантаження, скасування та приховування дій після 15 хвилин за годинником браузера. Звірка PostgreSQL показала по одному успішному платежу для кожного з трьох оплачених замовлень і жодного для скасованого. Сценарії в `audit-front/tests/reservation.browser.mjs` потребують підготовленого стенда з імітатором. Нові поля історії та маршрут скасування потребують оновлення Platform перед фронтендом.
- C004. 89 тестів Bun. У звіт покриття потрапили 33 зі 186 файлів src, а також тести. 82,43% функцій і 90,93% рядків стосуються цієї вибірки. Модель відновлення має 100% за обома показниками. Покриття решти застосунку цими числами не встановлено.
- C005. Повторна звірка підтвердила 85/3/12 профілів, 997 ненульових рухів, 2 фактичні використання GOLD і 0 повернень. Усі обов’язкові профілі збіглися, для 1455 спроб розбіжностей немає. Рівні залежать від кваліфікації, журнал містить лише фактичні рухи, утримання квоти не є покупками. Три відхилення залишаються попередженнями згідно з S6, S10, S11. [Пояснення орієнтирів](acceptance.md#відхилення).
