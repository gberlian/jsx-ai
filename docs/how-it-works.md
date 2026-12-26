# How jsx-ai works

jsx-ai turns a JSX prompt into a model request and returns text, tool calls and usage. It is a library: it runs no service.

## One call

![[../src/llm.ts#callLLM]]

![[../src/llm.ts#resolveCall]]

![[../src/internal/transport.ts#requestWithRetry]]

![[../src/providers/anthropic.ts#AnthropicProvider]]

## The agent loop

![[../src/agent.ts#runAgent]]

## Limits and subscription fallback

![[../README.md#Limits and subscription fallback]]

### Which route a call takes

![[../src/failover.ts#createFailover]]

![[../src/errors.ts#isCreditExhausted]]

### Paid API, then Claude, then ChatGPT

![[../README.md#Paid API, then Claude, then ChatGPT]]

![[../src/failover.ts#subscriptionIsOut]]

![[../src/failover.ts#allowsChatGPT]]

### Booking and settling a request

![[../src/failover.ts#RoutedProvider]]

![[../src/failover/prices.ts#worstCase]]

![[../src/failover/prices.ts#costNano]]

![[../src/failover/prices.ts#ANTHROPIC_PRICES]]

### App-scoped Responses relay

![[../README.md#ChatGPT through an app-scoped Responses relay]]

![[../src/providers/responses.ts#ResponsesRelay]]

![[../src/failover.ts#RoutedResponses]]

![[../src/llm.ts#requestData]]

### The usage file

![[../src/failover/ledger.ts#Ledger]]

### Server settings

![[../src/failover.ts#failoverFromEnv]]

## Voice with Fish Audio

### One spoken answer

![[../examples/fish-speak.tsx#L1-L24]]

### The voice agent

![[../examples/fish-voice.tsx#speak]]

![[../examples/fish-voice.tsx#transcribe]]

![[../examples/fish-voice.tsx#Moment]]

## ChatGPT login

![[codex-direct.md]]
