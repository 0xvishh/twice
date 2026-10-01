from collections import Counter


def histogram(words):
    return dict(Counter(w.lower() for w in words))


def top(words, n=3):
    return [w for w, _ in Counter(words).most_common(n)]
