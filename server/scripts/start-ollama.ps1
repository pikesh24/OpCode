# Starts the tutor's model server, headless, with the settings the threat model
# depends on. Run from any directory:  powershell -File server\scripts\start-ollama.ps1
#
# These live in a committed script rather than in shell history because that is
# the lesson the Piston container already taught twice: configuration that exists
# only in someone's terminal is configuration that silently disappears.
#
#   OLLAMA_HOST=127.0.0.1:11434  Loopback only. Ollama's API has no auth, so this
#                                binding is the whole of T7's defence. Never
#                                0.0.0.0, which setup guides commonly suggest.
#   OLLAMA_NO_CLOUD=1            Refuse `*-cloud` model tags, which otherwise
#                                forward the prompt (student code included) to
#                                ollama.com. See T7 / attack P4b.
#   OLLAMA_MAX_LOADED_MODELS=1   One model resident. A second would not fit
#                                beside Piston under load (step 0).
#   OLLAMA_NUM_PARALLEL=1        One reply at a time; the tutor queue owns
#                                concurrency. Two slots was not measured.
#
# Per-request settings (threads, context, reply length) are NOT here — they are
# sent with every request from server/src/tutor/config.ts, so they cannot be
# lost by restarting this process. 14 threads hung a reply for ten minutes.
#
# Use this, not the Ollama desktop app: the app holds ~3 GB of its own, keeps a
# chat database, and updates itself — and an update can change the chat
# template, which invalidates every measured leak rate.

$env:OLLAMA_HOST = '127.0.0.1:11434'
$env:OLLAMA_NO_CLOUD = '1'
$env:OLLAMA_MAX_LOADED_MODELS = '1'
$env:OLLAMA_NUM_PARALLEL = '1'

$exe = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
if (-not (Test-Path $exe)) { $exe = 'ollama' }

& $exe serve
