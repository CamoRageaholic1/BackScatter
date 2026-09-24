#!/usr/bin/env python3
"""Write test/fixtures/golden/<name>.json from pyotdr (an independent SR-4731 parser).

Usage:  python3 scripts/make-goldens.py [fixture_dir] [golden_dir]

Values are what pyotdr reports (its own rounding: key-event distances in km to 3 decimals,
losses to 3 decimals, summary positions in km to 6 decimals). Trace samples are converted to
this repo's display convention (-raw * scale / 1e6: 0 at the top, negative downward) from
pyotdr's "STV" output ((ymax - raw) * fs), so first/last/min/max/probe values compare directly.
"""
import glob
import json
import logging
import os
import sys

logging.disable(logging.CRITICAL)
from pyotdr import sorparse  # noqa: E402

here = os.path.dirname(os.path.abspath(__file__))
fix_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, '..', 'test', 'fixtures', 'sor')
out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, '..', 'test', 'fixtures', 'golden')
os.makedirs(out_dir, exist_ok=True)


def num(s):
    """'1.467700' / '-81.50 dB' / '10 ns' -> float."""
    if isinstance(s, (int, float)):
        return float(s)
    return float(str(s).split(' ')[0])


def golden(path):
    status, r, td = sorparse(path)
    g = {'file': os.path.basename(path), 'pyotdr_status': status, 'format': r['format'], 'version': r['version']}
    g['blocks'] = [
        {'name': b['name'], 'version': b['version'], 'size': b['size'], 'pos': b['pos']}
        for b in sorted(r['blocks'].values(), key=lambda b: b['order'])
    ]
    gp = r.get('GenParams', {})
    g['GenParams'] = {
        'language': gp.get('language'), 'cable ID': gp.get('cable ID'), 'fiber ID': gp.get('fiber ID'),
        'fiber type': gp.get('fiber type'), 'wavelength_nm': num(gp['wavelength']) if 'wavelength' in gp else None,
        'location A': gp.get('location A'), 'location B': gp.get('location B'),
        'cable code/fiber type': gp.get('cable code/fiber type'), 'build condition': gp.get('build condition'),
        'user offset': int(gp['user offset']) if 'user offset' in gp else None,
        'user offset distance': int(gp['user offset distance']) if 'user offset distance' in gp else None,
        'operator': gp.get('operator'), 'comments': gp.get('comments'),
    }
    g['SupParams'] = dict(r.get('SupParams', {}))
    fx = r['FxdParams']
    g['FxdParams'] = {
        'timestamp': int(fx['date/time'].split('(')[1].split(' ')[0]),
        'unit': fx['unit'][:2],
        'wavelength_nm': num(fx['wavelength']),
        'acquisition offset': fx['acquisition offset'],
        'acquisition offset distance': fx.get('acquisition offset distance'),
        'pulse width ns': num(fx['pulse width']),
        'sample spacing us': num(fx['sample spacing']),
        'num data points': fx['num data points'],
        'index': num(fx['index']),
        'BC': num(fx['BC']),
        'num averages': fx['num averages'],
        'averaging time s': num(fx['averaging time']) if 'averaging time' in fx else None,
        'range km': fx['range'],
        'resolution m': fx['resolution'],
        'acquisition range distance': fx.get('acquisition range distance'),
        'front panel offset': fx['front panel offset'],
        'noise floor level': fx['noise floor level'],
        'noise floor scaling factor': fx['noise floor scaling factor'],
        'power offset first point': fx['power offset first point'],
        'loss thr': num(fx['loss thr']), 'refl thr': num(fx['refl thr']), 'EOT thr': num(fx['EOT thr']),
        'trace type': fx['trace type'][:2] if 'trace type' in fx else None,
        'window': [fx['X1'], fx['Y1'], fx['X2'], fx['Y2']] if 'X1' in fx else None,
    }
    ke = r.get('KeyEvents', {})
    evs = []
    for i in range(1, ke.get('num events', 0) + 1):
        e = ke['event %d' % i]
        d = {
            'type': e['type'][:8], 'distance_km': num(e['distance']), 'slope': num(e['slope']),
            'splice loss': num(e['splice loss']), 'refl loss': num(e['refl loss']), 'comments': e['comments'],
        }
        if r['format'] == 2:
            for k in ('end of prev', 'start of curr', 'end of curr', 'start of next', 'peak'):
                d[k + '_km'] = num(e[k])
        evs.append(d)
    g['KeyEvents'] = {'num events': ke.get('num events', 0), 'events': evs, 'Summary': ke.get('Summary')}
    dp = r['DataPts']
    ymax = dp['max before offset']
    fs = 0.001 * dp['scaling factor']
    # pyotdr STV value v = (ymax_raw - raw) * fs = ymax - raw*fs  ->  ours = -raw*fs = v - ymax
    ys = [float(l.split('\t')[1]) - ymax for l in td]
    n = len(ys)
    probes = sorted(set([0, n // 4, n // 2, (3 * n) // 4, n - 1] + list(range(0, n, 997))))
    g['DataPts'] = {
        'num data points': dp['num data points'], 'num traces': dp['num traces'], 'scaling factor': dp['scaling factor'],
        'max before offset': dp['max before offset'], 'min before offset': dp['min before offset'],
        'n': n, 'first': ys[0], 'last': ys[-1], 'min': min(ys), 'max': max(ys),
        'sum': sum(ys), 'probes': [[i, ys[i]] for i in probes],
        'x_last_km': float(td[-1].split('\t')[0]),
    }
    ck = r.get('Cksum', {})
    g['Cksum'] = {'stored': ck.get('checksum'), 'computed': ck.get('checksum_ours'), 'match': ck.get('match')}
    return g


def main():
    files = sorted(glob.glob(os.path.join(fix_dir, '*.sor')))
    if not files:
        print('no .sor fixtures in', fix_dir)
        return 1
    for f in files:
        g = golden(f)
        name = os.path.splitext(os.path.basename(f))[0]
        with open(os.path.join(out_dir, name + '.json'), 'w') as fh:
            json.dump(g, fh, indent=1, sort_keys=True)
            fh.write('\n')
        print('golden', name, g['KeyEvents']['num events'], 'events,', g['DataPts']['n'], 'points, checksum match', g['Cksum']['match'])
    return 0


if __name__ == '__main__':
    sys.exit(main())
