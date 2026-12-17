"""Check only new commits. Never echo the identity that failed."""
import re
import subprocess
import sys

SAFE = re.compile(r'(?:[a-z0-9+_.\[\]-]+@users\.noreply\.github\.com|noreply@github\.com|[a-z0-9+_.-]+@streamdex\.invalid)', re.I)
TRAILER = re.compile(r'^[ \t]*(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|suggested-by):(.+)$', re.M | re.I)


def check(author, committer, message):
    addresses = [author, committer]
    for line in TRAILER.findall(message):
        addresses.extend(re.findall(r'[^\s<>]+@[^\s<>]+', line))
        if '@' in line and not re.search(r'[^\s<>]+@[^\s<>]+', line):
            return False
    return all(SAFE.fullmatch(addr.strip()) for addr in addresses)


def main(base, head):
    if not all(re.fullmatch('[a-f0-9]{40}', ref) for ref in (head, base)):
        raise SystemExit('Expected full commit IDs.')
    refs = [base+'..'+head] if base != '0'*40 else ['-1', head]
    log = subprocess.check_output(['git', 'log', '--no-show-signature', '-z',
                                   '--format=%H%x00%ae%x00%ce%x00%B', *refs, '--'])
    values = log.decode('utf-8','replace').split('\0')
    if (len(values)-1) % 4:
        raise SystemExit('Invalid Git metadata.')
    for i in range(0,len(values)-1,4):
        if not check(*values[i+1:i+4]):
            raise SystemExit('Use GitHub noreply for authors, committers, and credit trailers. Check commit '+values[i][:12])
    print('Commit identity checks passed for', (len(values)-1)//4, 'commits.')


if __name__ == '__main__':
    main(*sys.argv[1:])
