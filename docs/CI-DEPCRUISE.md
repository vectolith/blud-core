# Apply the dependency-rule step to CI

The token used to open this PR has no GitHub workflow scope, so .github/workflows/ci.yml
could not be changed. This is the exact change; run it once from the repo root:

    git apply ci-depcruise.diff
    git commit -am "CI: enforce dependency direction and fix smoke-test paths"
    git push

It does two things: adds "npm run depcruise" to the test job, and points the smoke test at
packages/runtime/dist/src/main.js (the old dist/src/runtime/main.js no longer exists).
