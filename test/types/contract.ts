// Type-level contract test: the hand-written public types in src/types.ts must match the types generated from
// openapi/merchant-api.json (src/generated/openapi.ts). `npm run test:types` fails when the contract drifts.
//
// Responses must match both ways (no missing, extra, or differently typed field). Request params must accept
// everything the contract accepts and have the same keys; they may be wider (MethodCode, boolean flags).

import type { operations } from '../../src/generated/openapi.js';
import type * as T from '../../src/types.js';

type Assignable<From, To> = [From] extends [To] ? true : false;
type SameKeys<A, B> = [keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : false) : false;
type RequiredKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T];
type Same<A, B> = Assignable<A, B> extends true ? (Assignable<B, A> extends true ? SameKeys<A, B> : false) : false;
/** Params: same keys, same required keys, and every contract value fits. */
type Accepts<Mine, Contract> = Assignable<Contract, Mine> extends true
  ? SameKeys<Mine, Contract> extends true
    ? [RequiredKeys<Mine>] extends [RequiredKeys<Contract>]
      ? [RequiredKeys<Contract>] extends [RequiredKeys<Mine>]
        ? true
        : false
      : false
    : false
  : false;
type Expect<T extends true> = T;

type Json<Op extends keyof operations, Status extends keyof operations[Op]['responses']> =
  operations[Op]['responses'][Status] extends { content: { 'application/json': infer B } } ? B : never;
type Body<Op extends keyof operations> = operations[Op] extends {
  requestBody: { content: { 'application/json': infer B } };
}
  ? B
  : never;
type Query<Op extends keyof operations> = NonNullable<operations[Op]['parameters']['query']>;
type ErrorBody = import('../../src/generated/openapi.js').components['schemas']['Error'];

export type Checks = [
  // Checkout sessions
  Expect<Accepts<T.CheckoutSessionCreateParams, Body<'createCheckoutSession'>>>,
  Expect<Accepts<T.CheckoutItem, Body<'createCheckoutSession'>['items'][number]>>,
  Expect<Accepts<T.Customer, NonNullable<Body<'createCheckoutSession'>['customer']>>>,
  Expect<Same<T.CheckoutSession, Json<'createCheckoutSession', 201>>>,
  Expect<Same<T.CheckoutSessionDetails, Json<'getCheckoutSession', 200>>>,
  Expect<Same<T.Transaction, NonNullable<Json<'getCheckoutSession', 200>['payment']>>>,
  // Transactions
  Expect<Accepts<T.TransactionCreateParams, Body<'createTransaction'>>>,
  Expect<Same<T.Transaction, Json<'createTransaction', 201>>>,
  Expect<Accepts<T.TransactionListParams, Query<'listTransactions'>>>,
  Expect<Same<T.TransactionList, Json<'listTransactions', 200>>>,
  Expect<Same<T.TransactionSummary, Json<'listTransactions', 200>['data'][number]>>,
  Expect<Same<T.Transaction, Json<'getTransaction', 200>>>,
  Expect<Same<T.Transaction, Json<'closeTransaction', 200>>>,
  Expect<Same<T.PaymentInstructions, NonNullable<Json<'getTransaction', 200>['instructions']>>>,
  // Payment links
  Expect<Accepts<T.PaymentLinkCreateParams, Body<'createPaymentLink'>>>,
  Expect<Same<T.PaymentLink, Json<'createPaymentLink', 201>>>,
  Expect<Same<T.PaymentLink, Json<'getPaymentLink', 200>>>,
  // Payment methods
  Expect<Accepts<T.PaymentMethodListParams, Query<'listPaymentMethods'>>>,
  Expect<Same<T.PaymentMethodList, Json<'listPaymentMethods', 200>>>,
  Expect<Same<T.PaymentMethod, Json<'listPaymentMethods', 200>['items'][number]>>,
  Expect<Accepts<T.PaymentMethodFeesParams, Query<'calculatePaymentMethodFees'>>>,
  Expect<Same<T.PaymentMethodFees, Json<'calculatePaymentMethodFees', 200>>>,
  // Errors
  Expect<Same<T.ApiErrorBody, ErrorBody>>,
];

// The checks above must be able to fail: a few deliberate mismatches.
type MissingField = Omit<T.CheckoutSession, 'token'>;
type ExtraField = T.CheckoutSession & { refund_id: string };
type WrongType = Omit<T.PaymentLink, 'amount'> & { amount: string };
type OptionalRequired = Omit<T.CheckoutSessionCreateParams, 'items'> & { items?: T.CheckoutItem[] };
export type NegativeChecks = [
  Expect<Same<MissingField, Json<'createCheckoutSession', 201>> extends false ? true : false>,
  Expect<Same<ExtraField, Json<'createCheckoutSession', 201>> extends false ? true : false>,
  Expect<Same<WrongType, Json<'getPaymentLink', 200>> extends false ? true : false>,
  Expect<Accepts<OptionalRequired, Body<'createCheckoutSession'>> extends false ? true : false>,
];
