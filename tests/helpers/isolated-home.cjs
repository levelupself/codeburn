// Preload for CLI child processes; start them through tests/helpers/test-home.ts. Every default
// data path resolves inside the synthetic home, host-home access fails and is recorded for the
// parent test file, and the network is unreachable.
require('./deny-network.cjs')
require('./isolation.cjs').isolateChild()
