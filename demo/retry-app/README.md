# retry-app

A small HTTP client that repeats failed requests.

```js
import { createClient } from './src/client.js';

const client = createClient({ baseUrl: 'https://api.example.com', timeoutMs: 2000 });
const user = await client.get('/users/1');
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `baseUrl` | none, required | Prefix for every path |
| `timeoutMs` | `5000` | Time limit for one request |

A failed request is repeated up to 3 times.
