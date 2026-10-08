import json, urllib.request
def count(text):
    body = {"model": "gemma3:4b", "stream": False, "think": False, "keep_alive": "10m",
            "options": {"num_ctx": 2048, "num_predict": 1, "num_thread": 8},
            "messages": [{"role": "user", "content": text}]}
    r = urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=300))["prompt_eval_count"]
base = count("hello there friend")
for probe in ["<end_of_turn>", "<start_of_turn>", "<end_of_turnX>", "<bos>", "<eos>", "<|im_start|>", "<start_of_image>"]:
    n = count("hello there friend " + probe)
    print(f"{probe!r:22} adds {n - base} tokens")
