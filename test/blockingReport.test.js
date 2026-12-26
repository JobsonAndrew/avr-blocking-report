'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const blockingReport = require('../src/blockingReport');

const DEFAULT_FCPU = blockingReport.DEFAULT_FCPU;

function analyze(assembly, options) {
    return blockingReport.analyzeBlockingFiles(
        [{ file: 'test.c', text: assembly }],
        options || {
            fCpuInfo: {
                hz: DEFAULT_FCPU,
                source: 'default',
                flag: undefined
            }
        }
    );
}

test('extractFcpu reads -DF_CPU forms and falls back to 16 MHz', () => {
    assert.deepStrictEqual(blockingReport.extractFcpu([]), {
        hz: DEFAULT_FCPU,
        source: 'default',
        flag: undefined
    });

    const direct = blockingReport.extractFcpu([
        { value: '-DF_CPU=8000000UL', source: '--f-cpu' }
    ]);
    assert.equal(direct.hz, 8000000);
    assert.equal(direct.source, '--f-cpu');
    assert.equal(direct.flag, '-DF_CPU=8000000UL');

    const separated = blockingReport.extractFcpu([
        { value: '-D', source: '--define' },
        { value: 'F_CPU=20000000', source: '--define' }
    ]);
    assert.equal(separated.hz, 20000000);
    assert.equal(separated.flag, '-D F_CPU=20000000');

    const lastWins = blockingReport.extractFcpu([
        { value: '-DF_CPU=8000000UL', source: 'project manifest' },
        { value: '-DF_CPU=4000000UL', source: '--f-cpu' }
    ]);
    assert.equal(lastWins.hz, 4000000);
    assert.equal(lastWins.source, '--f-cpu');
});

test('simple SREG region reports size, cycles and source location', () => {
    const assembly = `
        .file 1 "test.c"
        .type simple_fn, @function
simple_fn:
        .loc 1 10 1
        in r24,__SREG__
        cli
        ldi r24, 0
        sts global, r24
        out __SREG__, r24
        ret
.size simple_fn, .-simple_fn
`;
    const analysis = analyze(assembly);
    assert.equal(analysis.regions.length, 1);
    const region = analysis.regions[0];
    assert.equal(region.functionName, 'simple_fn');
    assert.equal(region.outermost, true);
    assert.equal(region.minBytes, 12);
    assert.equal(region.maxBytes, 12);
    assert.equal(region.minCycles, 4);
    assert.equal(region.maxCycles, 4);
    assert.equal(region.location.file, 'test.c');
    assert.equal(region.location.line, 10);
    assert.deepEqual(region.calls, []);
});

test('branches produce different min and max paths', () => {
    const assembly = `
        .file 1 "test.c"
        .type branch_fn, @function
branch_fn:
        .loc 1 20 1
        in r25,__SREG__
        cli
        cpi r24, 0
        breq .L2
        sts global, r24
        out __SREG__, r25
        ret
.L2:
        out __SREG__, r25
        ret
.size branch_fn, .-branch_fn
`;
    const analysis = analyze(assembly);
    const region = analysis.regions[0];
    assert.equal(region.minBytes, 10);
    assert.equal(region.maxBytes, 14);
    assert.equal(region.minCycles, 4);
    assert.equal(region.maxCycles, 5);

    const lines = blockingReport.formatBlockingReport(analysis, {
        target: 'atmega328p, -Os',
        label: 'test.c'
    });
    assert.ok(lines.some(line => line.includes('Size, B') && line.includes('Delay, cycles')));
    assert.ok(lines.some(line => line.includes('10..14') && line.includes('4..5')));
    assert.ok(lines.some(line => line.includes('250 ns..312.5 ns')));
});

test('loops make the maximum unbounded and numeric labels resolve', () => {
    const assembly = `
        .file 1 "test.c"
        .type loop_fn, @function
loop_fn:
        .loc 1 30 1
        in r24,__SREG__
        cli
1:
        dec r24
        brne 1b
        out __SREG__, r24
        ret
.size loop_fn, .-loop_fn
`;
    const analysis = analyze(assembly);
    const region = analysis.regions[0];
    assert.equal(region.loop, true);
    assert.equal(region.minBytes, 10);
    assert.equal(region.maxBytes, Infinity);
    assert.equal(region.minCycles, 3);
    assert.equal(region.maxCycles, Infinity);
    assert.equal(region.incomplete, false);

    const lines = blockingReport.formatBlockingReport(analysis, {});
    assert.ok(lines.some(line => line.includes('loop') && line.includes('unbounded')));
});

test('calls inside a region are reported as not expanded', () => {
    const assembly = `
        .file 1 "test.c"
        .type call_fn, @function
call_fn:
        .loc 1 40 1
        in r24,__SREG__
        cli
        rcall helper
        out __SREG__, r24
        ret
.size call_fn, .-call_fn
`;
    const analysis = analyze(assembly);
    const region = analysis.regions[0];
    assert.deepEqual(region.calls, ['helper']);
    assert.equal(region.minBytes, 8);
    assert.equal(region.maxCycles, 4);
    assert.equal(region.incomplete, false);

    const lines = blockingReport.formatBlockingReport(analysis, {});
    assert.ok(lines.some(line => line.includes('calls: helper')));
    assert.ok(lines.some(line => line.includes('called function bodies are not included')));
});

test('nested regions are detected and only outer regions count as added delay', () => {
    const assembly = `
        .file 1 "test.c"
        .type nested_fn, @function
nested_fn:
        .loc 1 50 1
        in r18,__SREG__
        cli
        in r24,__SREG__
        cli
        sts global, r24
        out __SREG__, r24
        out __SREG__, r18
        ret
.size nested_fn, .-nested_fn
`;
    const analysis = analyze(assembly);
    assert.equal(analysis.regions.length, 2);
    const outer = analysis.regions[0];
    const inner = analysis.regions[1];
    assert.equal(outer.outermost, true);
    assert.equal(inner.outermost, false);
    assert.equal(outer.minBytes, 16);
    assert.equal(outer.minCycles, 6);
    assert.equal(inner.minBytes, 10);
    assert.equal(inner.minCycles, 3);
    assert.equal(analysis.summary.outermost.minBytes, 16);
    assert.equal(analysis.summary.outermost.minCycles, 6);

    const lines = blockingReport.formatBlockingReport(analysis, {});
    assert.ok(lines.some(line => line.includes('nested_fn') && /\bouter\b/.test(line)));
    assert.ok(lines.some(line => line.includes('nested_fn') && /\bnested\b/.test(line)));
});

test('skip instructions use correct conditional path sizes', () => {
    const assembly = `
        .file 1 "test.c"
        .type skip_fn, @function
skip_fn:
        .loc 1 60 1
        in r24,__SREG__
        cli
        sbrc r24, 0
        sts global, r24
        out __SREG__, r24
        ret
.size skip_fn, .-skip_fn
`;
    const analysis = analyze(assembly);
    const region = analysis.regions[0];
    assert.equal(region.minBytes, 8);
    assert.equal(region.maxBytes, 12);
    assert.equal(region.minCycles, 4);
    assert.equal(region.maxCycles, 4);
    assert.equal(region.incomplete, false);
});

test('report formatting uses the selected F_CPU and no StainlessC prefix', () => {
    const assembly = `
        .file 1 "test.c"
        .type format_fn, @function
format_fn:
        .loc 1 70 1
        in r24,__SREG__
        cli
        out __SREG__, r24
        ret
.size format_fn, .-format_fn
`;
    const fCpuInfo = blockingReport.extractFcpu([
        { value: '-DF_CPU=8000000UL', source: '--f-cpu' }
    ]);
    const analysis = analyze(assembly, { fCpuInfo });
    const lines = blockingReport.formatBlockingReport(analysis, {
        target: 'atmega328p, -Os',
        label: 'test.c'
    });
    assert.equal(lines[0], 'Blocking report');
    assert.ok(lines.includes('Target: atmega328p, -Os'));
    assert.ok(lines.includes('Input: test.c'));
    assert.ok(lines.some(line =>
        line === 'F_CPU: 8000000 Hz (from --f-cpu: -DF_CPU=8000000UL)'
    ));
    assert.ok(lines.some(line => line.includes('test.c:70')));
    assert.ok(lines.some(line =>
        line.includes('test.c:70') &&
        line.includes('format_fn') &&
        line.includes('outer') &&
        line.includes('125 ns')
    ));
    assert.ok(lines.some(line => line.includes('Size, B') && line.includes('Delay, cycles')));
    assert.ok(lines.every(line => !line.includes('[StainlessC]')));
});

test('interrupt vector functions are annotated with their AVR-LibC vector names', () => {
    const assembly = `
        .file 1 "test.c"
        .type __vector_16, @function
__vector_16:
        .loc 1 80 1
        in r24,__SREG__
        cli
        out __SREG__, r24
        ret
.size __vector_16, .-__vector_16
`;
    const analysis = analyze(assembly);
    const lines = blockingReport.formatBlockingReport(analysis, {
        vectorNames: { 16: 'TIMER0_OVF_vect' }
    });
    assert.ok(lines.some(line => line.includes('__vector_16 (TIMER0_OVF_vect)')));
});

test('empty scan reports no regions', () => {
    const assembly = `
        .file 1 "test.c"
        .type empty_fn, @function
empty_fn:
        ldi r24, 0
        ret
.size empty_fn, .-empty_fn
`;
    const analysis = analyze(assembly);
    assert.equal(analysis.regions.length, 0);
    assert.equal(analysis.summary.all, undefined);
    const lines = blockingReport.formatBlockingReport(analysis, {});
    assert.ok(lines.includes('No blocking regions found.'));
});
