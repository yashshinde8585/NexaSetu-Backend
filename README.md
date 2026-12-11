# NexaSetu Backend

NexaSetu is a project management platform for software teams. Its backend provides REST APIs for workspaces, projects, sprints, tasks, authentication, permissions and billing. It also processes GitHub webhooks, natural language commands through Magic Bar, background jobs and real-time updates.

The HTTP server and background worker have separate entry points: `server.js` and `worker.js`.

## Technology stack

| Technology | Purpose |
| --- | --- |
| Node.js, Express 5 | HTTP server and REST APIs |
| MongoDB, Mongoose | Persistent storage and data models |
| Redis, ioredis | Queue storage and caching |
| BullMQ | Background jobs, scheduling and retries |
| Socket.IO | Real-time communication |
| Zod | Request and AI output validation |
| JWT, Supabase | Authentication and related integrations |
| GitHub API and webhooks | Repository integration |
| Winston | Application logging |
| Swagger | API documentation |
| Jest | Automated testing |
| ESLint, Prettier | Code analysis and formatting |
| Docker Compose | Local service infrastructure |

## Architecture

The backend separates HTTP request handling, business logic, database access and asynchronous processing. The following diagram shows the intended relationships between these components; individual features may follow different paths.

```mermaid
flowchart TD
    Client[React frontend] -->|HTTP| App[Express application]
    GitHub[GitHub webhooks] --> App
    App --> Routes[Routes and middleware]
    Routes --> Validation[Input validation]
    Validation --> Controllers[Controllers]
    Controllers --> Logic[Services and feature modules]
    Logic --> Repositories[Repositories and models]
    Repositories --> Mongo[(MongoDB)]
    Logic -->|Enqueue work| Queue[BullMQ]
    Queue <--> Redis[(Redis)]
    Worker[Background workers] <--> Redis
    Worker --> Logic
    Logic --> Events[Application events]
    Events --> Socket[Socket.IO]
    Socket <-->|Real-time communication| Client
```

A typical HTTP request enters through a route, passes through the applicable middleware and validation, and reaches a controller. Services apply business rules, while repositories and models handle persistence. The controller returns the result to the client. Operations that need background processing can be queued for a worker instead of blocking the request on external services.

## Project structure

```text
NexaSetu-Backend/
├── .env                   # Local configuration and secrets (not committed)
├── docker-compose.yml      # Local infrastructure
├── package.json            # Dependencies and npm scripts
├── package-lock.json
├── jest.config.js          # Test configuration
├── eslint.config.js        # Lint rules
├── .prettierrc             # Formatting rules
├── .prettierignore
├── .gitignore
├── README.md
├── server.js               # HTTP server entry point
├── worker.js               # Background worker entry point
├── scripts/                # Project maintenance scripts
├── tests/                  # Automated tests, integration tests and mocks
└── src/
    ├── app.js              # Express application configuration
    ├── socket.js           # Socket.IO setup
    ├── config/             # Database, Redis, Supabase, permissions and plans
    ├── controllers/        # HTTP request and response handlers
    ├── events/             # Domain events
    ├── features/           # Feature modules: AI, auth and tasks
    ├── jobs/               # BullMQ queues, workers and recurring jobs
    ├── middlewares/        # Auth, validation, rate limits and error handling
    ├── models/             # Mongoose schemas and plugins
    ├── repositories/       # Database access
    ├── routes/             # Versioned API, health and webhook routes
    ├── scripts/            # Database, role and user migrations
    ├── services/           # Business logic and shared services
    ├── socket/             # Room and event handlers
    ├── tests/              # Internal tests
    ├── utils/              # Logging, caching, context and shared helpers
    └── validators/         # Request and AI output schemas
```

## Local development

### Prerequisites

Install Node.js and npm, Docker with the Compose plugin, and Git. Check `package.json` for any required Node.js version. If MongoDB and Redis are already running locally, Docker is optional.

From the backend root, install the locked dependencies:

```bash
npm ci
```

### Environment variables

Create a `.env` file in the backend root. The following values are a local development example based on the existing configuration documentation. Check `src/config/` for the full list of required variables, their exact names and defaults.

```dotenv
PORT=5000
MONGODB_URI=mongodb://localhost:27017/nexasetu
REDIS_URL=redis://localhost:6379
JWT_SECRET=replace_with_a_secure_random_secret
SUPABASE_URL=your_supabase_project_url
SUPABASE_KEY=your_supabase_anon_key
GITHUB_TOKEN=your_github_personal_access_token
```

Use separate credentials for development, testing and production. Never commit `.env` or copy production credentials into a local test environment. Use a GitHub token with only the permissions required by the integration.

### Start MongoDB and Redis

Use the existing `docker-compose.yml` rather than maintaining a second copy of its configuration in this document.

```bash
docker compose up -d
```

Inspect the running services when troubleshooting connections:

```bash
docker compose ps
docker compose logs --tail=100
```

### Start the application

Development mode:

```bash
npm run dev
```

Production server command:

```bash
npm run start
```

Use `npm run` to list the available project scripts. Check `worker.js` and the worker-related npm scripts to determine how background workers are started. If there is no dedicated script and `worker.js` is designed to run directly, start it in a separate terminal with `node worker.js`.

For local development, the example configuration uses port `5000`. Confirm the listening port in the startup logs. The API and worker must use compatible Redis and database configuration.

## API reference

REST endpoints are defined in `src/routes/`, with the versioned API under `/api/v1/`. Check route definitions, validators and Swagger configuration for the full API contract. The following endpoints and examples are carried over from the existing API documentation.

| Method | Path | Authentication | Description |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/register` | Public | Register a user |
| POST | `/api/v1/auth/login` | Public | Authenticate a user |
| GET | `/api/v1/projects` | Required | Retrieve projects |
| PATCH | `/api/v1/tasks/:id` | Required | Update task details |
| GET | `/api/v1/epi/metrics` | Required | Retrieve project engineering metrics |
| POST | `/api/v1/magic/execute` | Required | Execute a Magic Bar command |

Authentication alone does not grant access to every resource. Protected operations must also enforce the applicable workspace, project and role permissions.

### Magic Bar command example

`POST /api/v1/magic/execute`

The existing API documentation specifies JWT authentication through an HTTP-only cookie.

Example request body:

```json
{
  "prompt": "/task create \"Refactor database index\" --assign alex",
  "projectId": "60d5ec49f83c2c5468d6ef2c0"
}
```

Example successful response (`200 OK`):

```json
{
  "success": true,
  "action": "task_created",
  "data": {
    "id": "60d5ec49f83c2c5468d6ef8d0",
    "title": "Refactor database index",
    "assignedTo": "alex",
    "status": "todo"
  }
}
```

Replace example IDs and usernames with valid values from your test workspace. Verify the current response schema and status codes against the route and controller before integrating a client.

## Background jobs

BullMQ uses Redis to store and coordinate jobs that are processed by background workers. Job definitions and processors are located in `src/jobs/`; `worker.js` is the worker entry point.

The existing documentation describes worker concurrency of three jobs, five configured attempts with exponential backoff starting at 1,000 ms, structured logging of failed jobs, and an HTTP `202 Accepted` response for asynchronously ingested GitHub webhooks. Verify these settings in the queue and webhook implementations, since different queues may have different policies. In BullMQ, `attempts` normally includes the initial attempt, not just retries.

A job accepted by the API is not necessarily complete. When reviewing a background operation, trace the enqueue call, worker processor, retry policy, database update and completion event. Check how duplicate deliveries and retried jobs avoid repeating side effects.

Socket.IO setup is in `src/socket.js`, with room and event handlers in `src/socket/`. Review connection authentication and room authorization when adding or modifying real-time events.

## Database and architectural decisions

MongoDB stores application data through Mongoose models in `src/models/`. Repositories in `src/repositories/` provide the data access layer. The existing documentation identifies workspaces, projects, tasks and AI command audit logs as key entities. Task dependencies and GitHub issue references support project workflows and repository synchronization.

The existing documentation also lists these indexes:

| Index | Intended use |
| --- | --- |
| `{ projectId: 1, status: 1 }` | Filter tasks by project and status |
| `{ githubIssueId: 1 }` | Look up tasks from GitHub issue references |

Confirm the actual model declarations and database indexes before relying on them for query performance. Review pagination, query scope and related-record updates when changing persistence logic.

MongoDB provides flexibility for evolving task and audit-log structures, at the cost of requiring explicit data validation and consistency rules. BullMQ reuses Redis for background work, avoiding the need for a separate streaming platform where job queues are sufficient. Express supports the existing middleware and Socket.IO integration. These choices suit different requirements; they do not establish that the alternatives are inherently slower, less secure or more expensive.

## Testing

Jest is configured in `jest.config.js`. Tests are present in both `tests/` and `src/tests/`; check the configuration for discovery rules and environment setup.

List available npm scripts with `npm run`. If the project defines a test script, run it using `npm test`. To invoke Jest directly with the existing configuration, use:

```bash
npx jest
```

Run a specific test file or request a coverage report:

```bash
npx jest tests/sprintP1Fixes.test.js
npx jest --coverage
```

Use a separate test database and Redis instance for tests that require real services. Never run destructive tests against production data.

Existing test files cover or are intended to cover the following areas, based on their names:

| Test file | Area |
| --- | --- |
| `authJit.test.js` | Authentication and user provisioning |
| `billingController.test.js` | Billing controller |
| `config.test.js`, `health.test.js` | Configuration and health checks |
| `logging.test.js` | Logging |
| `socketAuth.test.js` | Socket authentication |
| `sprintP1Fixes.test.js`, `sprintP2Fixes.test.js` | Sprint regression scenarios |
| `workspaceSubscription.test.js` | Subscription behaviour |
| `integration/`, `mocks/` | Integration tests and dependency substitutes |

Read assertions before assuming coverage. Unit tests should verify individual business rules; integration tests should verify interactions between modules and external services. Passing tests and high coverage do not guarantee correctness.

## Reading and reviewing the code

For a first contribution, start with `package.json`, `server.js` and `src/app.js`. Follow a single feature through its route, middleware, validators, controller, service and data access code. Read the associated models and tests to understand expected behaviour. For asynchronous features, follow `worker.js`, job processors, events and socket handlers where applicable.

Before changing a feature, check the following:

- **Correctness:** business rules, boundary cases and failure handling.
- **Security:** authentication, authorization, workspace isolation and input validation.
- **Data integrity:** related records, concurrent updates and duplicate operations.
- **Performance:** unnecessary queries, unbounded responses and background job behaviour.
- **Maintainability:** clear responsibilities, existing conventions and unnecessary duplication.
- **Tests:** relevant assertions, regression cases and integration coverage.

Use `git diff` and `git diff --staged` to review local changes. Review related files before reporting a missing check; it may already exist in middleware, a service or a model. Document confirmed issues with file locations, reproduction steps, impact and suggested fixes.

### AI-assisted code review and testing

AI coding agents can help trace execution paths, propose test cases, run existing tests and investigate failures. Keep the agent's scope limited to the feature under review and use an isolated test environment.

Agents should derive expected behaviour from business requirements, not simply copy the existing implementation. Require evidence for reported findings, distinguish untested scenarios from passing tests, and preserve existing assertions. Do not allow an agent to weaken tests, expose secrets or modify application code during a read-only review. Review generated tests before committing them.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Server fails to start | Environment configuration, port conflicts and startup logs |
| Database connection fails | MongoDB status, connection URI and credentials |
| Jobs remain queued | Redis connectivity, worker startup and queue names |
| Jobs fail repeatedly | Processor errors, retry configuration and external service access |
| Protected requests fail | Authentication state, cookies, permissions and applicable CSRF checks |
| Real-time updates are missing | Socket connection, authentication, room membership and event names |
| Tests fail locally | Jest configuration, test fixtures and isolated service availability |

Use application and worker logs to identify the failing component before changing configuration or restarting services. For deployment, configure the API and worker according to their actual startup scripts, supply secrets through the deployment environment and verify connectivity to MongoDB and Redis.
