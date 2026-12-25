# Git compatibility tests

Every site has a Git repository, served by our own code (`packages/core/src/git/`), not by Git.
These tests ask whether a Git client can tell. Real `git` commands run against two servers side by
side, Flamingo's (`@flamingo/emulator`: the Worker, its Durable Objects and object storage) and
Git's own (`git http-backend`), and both must do the same.

```bash
pnpm test:git                                             # everything, the same cases every time
pnpm test:git -- src/push.test.ts                         # one file
GIT_FUZZ_SEED=random GIT_FUZZ_SCALE=10 pnpm test:git      # look for new failures, 10x as long
```

They need `git` with `git http-backend`, which Git's packages include.

| File | What it asks |
| :--- | :--- |
| `fetch.test.ts` | Clones, fetches and ref listings over protocol v0, v1 and v2, of a repository with one of everything. |
| `shallow.test.ts` | Shallow clones (`--depth`, `--shallow-since`, `--shallow-exclude`), and fetches that move where they end. |
| `push.test.ts` | Every kind of push: forced, atomic, deleting, thin, chunked, from shallow clones, and those Git refuses. |
| `session.fuzz.test.ts` | Random histories, pushes and fetches, compared after every step. |
| `objects.fuzz.test.ts` | Packs, trees and ref names we write or accept, judged by `git index-pack`, `fsck` and `check-ref-format`. |
| `http.fuzz.test.ts` | Damaged requests no Git client sends: a 400 with the error envelope, and an intact repository. |

`packages/core/src/git/*.fuzz.test.ts` fuzzes the same code in process, without Git, thousands of
cases at a time. `pnpm test` runs those.

## When a fuzz test fails

fast-check prints the smallest failing case with its seed and path. Set `GIT_FUZZ_SEED` to that seed
and run the file again to get the same failure. Once it is fixed, add the case to `fetch.test.ts`,
`shallow.test.ts` or `push.test.ts`, so that it is always tried and has a name.

## Where Flamingo differs on purpose

- A shallow clone can push only when the server already has the history it lacks.
- Partial clones (`--filter`) get every object.
- A branch must point to a commit in all cases, ref names have at most 256 characters, and files at
  most 2 MiB.
- The first push to an empty repository makes its branch the default one if there is no `main`.
