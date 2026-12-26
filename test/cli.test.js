'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../src/cli');
const compiler = require('../src/compiler');
const packageJson = require('../package.json');

const INLINE_ASM_SOURCE = `volatile unsigned char shared;

int main(void)
{
    unsigned char sreg;
    __asm__ __volatile__("in %0,__SREG__\\n\\tcli" : "=r"(sreg));
    shared++;
    __asm__ __volatile__("out __SREG__,%0" :: "r"(sreg));
    return 0;
}
`;

function runCli(argv, cwd) {
    let stdout = '';
    let stderr = '';
    const code = cli.main(argv, {
        cwd,
        stdout: {
            write(text) {
                stdout += text;
            }
        },
        stderr: {
            write(text) {
                stderr += text;
            }
        }
    });
    return { code, stdout, stderr };
}

function withTempDirectory(callback) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'avr-blocking-report-test-')
    );
    try {
        return callback(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

function findWorkingCompiler() {
    try {
        const info = compiler.resolveAvrGcc();
        const msys2Bin = compiler.resolveMsys2Bin();
        const environment = compiler.buildEnvironment(info, msys2Bin);
        const result = compiler.runCompiler(info, ['--version'], {
            cwd: process.cwd(),
            env: environment
        });
        if (result.status !== 0) {
            return undefined;
        }
        return { info, msys2Bin };
    } catch (error) {
        return undefined;
    }
}

const workingCompiler = findWorkingCompiler();

function compilerArguments() {
    const args = ['--avr-gcc', workingCompiler.info.path];
    if (workingCompiler.msys2Bin) {
        args.push('--msys2-bin', workingCompiler.msys2Bin);
    }
    return args;
}

test('--help and --version work without a compiler', () => {
    const help = runCli(['--help'], process.cwd());
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: avr-blocking-report/);
    assert.match(help.stdout, /--project/);

    const version = runCli(['--version'], process.cwd());
    assert.equal(version.code, 0);
    assert.equal(version.stdout, `${packageJson.version}\n`);
});

test('bin entry point runs the CLI', () => {
    const result = childProcess.spawnSync(
        process.execPath,
        [path.join(__dirname, '..', 'bin', 'avr-blocking-report.js'), '--version'],
        { encoding: 'utf8' }
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), packageJson.version);
});

test('parseArguments preserves option order and accepts short forms', () => {
    const options = cli.parseArguments([
        '--mcu=atmega328p',
        '--optimization=-O2',
        '-I', 'include',
        '-Iextra',
        '-D', 'FOO=1',
        '-DBAR',
        '--cflag', '-std=gnu23',
        '--f-cpu', '8000000UL',
        'main.c'
    ]);
    assert.equal(options.mcu, 'atmega328p');
    assert.equal(options.optimization, '-O2');
    assert.deepEqual(options.includeDirectories, ['include', 'extra']);
    assert.deepEqual(options.cliFlags, [
        { value: '-DFOO=1', source: '-D' },
        { value: '-DBAR', source: '-D' },
        { value: '-std=gnu23', source: '--cflag' },
        { value: '-DF_CPU=8000000UL', source: '--f-cpu' }
    ]);
    assert.deepEqual(options.sources, ['main.c']);
});

test('parseArguments rejects unknown options and missing values', () => {
    assert.throws(
        () => cli.parseArguments(['--unknown']),
        /Unknown option: --unknown/
    );
    assert.throws(
        () => cli.parseArguments(['--mcu']),
        /Option --mcu requires a value/
    );
});

test('directories are scanned recursively and non-C files are ignored', () => {
    withTempDirectory(directory => {
        fs.mkdirSync(path.join(directory, 'src', 'sub'), { recursive: true });
        fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'root.scl'), '');
        fs.writeFileSync(path.join(directory, 'src', 'a.c'), '');
        fs.writeFileSync(path.join(directory, 'src', 'b.txt'), '');
        fs.writeFileSync(path.join(directory, 'src', 'sub', 'c.sclang'), '');
        fs.writeFileSync(path.join(directory, 'node_modules', 'skip.c'), '');

        const found = cli.expandInputPaths([directory], directory);
        assert.deepEqual(found, [
            path.join(directory, 'root.scl'),
            path.join(directory, 'src', 'a.c'),
            path.join(directory, 'src', 'sub', 'c.sclang')
        ]);

        assert.throws(
            () => cli.expandInputPaths(['src/b.txt'], directory),
            /Unsupported source file type/
        );
    });
});

test('project manifest supplies sources, flags and include directories', () => {
    withTempDirectory(directory => {
        fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
        fs.mkdirSync(path.join(directory, 'include'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'src', 'main.c'), INLINE_ASM_SOURCE);
        fs.writeFileSync(
            path.join(directory, 'sclang.project.json'),
            JSON.stringify({
                name: 'demo',
                mcu: 'atmega328p',
                sources: ['src/*.c'],
                includeDirectories: ['include'],
                compilerFlags: ['-DF_CPU=8000000UL'],
                optimization: '-O2'
            })
        );

        const options = cli.parseArguments([
            '--project', 'sclang.project.json',
            '--mcu', 'atmega2560',
            '--include', 'extra',
            '--f-cpu', '16000000UL'
        ]);
        const target = cli.resolveTarget(options, directory);
        assert.equal(target.mcu, 'atmega2560');
        assert.equal(target.optimization, '-O2');
        assert.equal(target.cwd, directory);
        assert.equal(target.label, 'project "demo" (1 source)');
        assert.deepEqual(target.sources, [path.join(directory, 'src', 'main.c')]);
        assert.deepEqual(target.includeDirectories, [
            path.join(directory, 'include'),
            path.join(directory, 'extra')
        ]);
        assert.deepEqual(target.flagEntries, [
            { value: '-DF_CPU=8000000UL', source: 'project manifest' },
            { value: '-DF_CPU=16000000UL', source: '--f-cpu' }
        ]);

        assert.throws(
            () => cli.resolveTarget(
                cli.parseArguments(['--project', 'sclang.project.json', 'main.c']),
                directory
            ),
            /Do not combine --project/
        );
    });
});

test('AVR vector macro output maps numbers to vector names', () => {
    const vectors = compiler.parseAvrVectorMacros([
        '#define TIMER0_OVF_vect _VECTOR(16)',
        '#define TIMER0_OVF_vect_num 16',
        '#define SPI0_STC_vect_num 17',
        '#define USART0_RX_vect _VECTOR(18)',
        '#define USART0_RX_vect_num 18'
    ].join('\n'));
    assert.deepEqual(vectors, {
        16: 'TIMER0_OVF_vect',
        17: 'SPI0_STC_vect',
        18: 'USART0_RX_vect'
    });
});

test('direct target requires an MCU', () => {
    withTempDirectory(directory => {
        fs.writeFileSync(path.join(directory, 'main.c'), INLINE_ASM_SOURCE);
        assert.throws(
            () => cli.resolveTarget(
                cli.parseArguments(['main.c']),
                directory
            ),
            /MCU is required/
        );
    });
});

test(
    'compiles a C file and reports its blocking region',
    { skip: workingCompiler ? false : 'AVR GCC is not available' },
    () => {
        withTempDirectory(directory => {
            fs.writeFileSync(path.join(directory, 'main.c'), INLINE_ASM_SOURCE);
            const result = runCli([
                ...compilerArguments(),
                '--mcu', 'atmega328p',
                '--f-cpu', '8000000UL',
                'main.c'
            ], directory);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(result.stderr, '');
            assert.match(result.stdout, /^Blocking report/m);
            assert.match(result.stdout, /F_CPU: 8000000 Hz \(from --f-cpu: -DF_CPU=8000000UL\)/);
            assert.match(result.stdout, /Blocking regions: 1 \(outermost 1, nested 0\)/);
            assert.match(
                result.stdout,
                /^#\s+Location\s+Function\s+Scope\s+Size, B\s+Delay, cycles\s+Delay, time\s+Notes/m
            );
            assert.match(result.stdout, /^\d+\s+main\.c:\d+/m);
        });
    }
);

test(
    'compiles a project manifest and uses its F_CPU flag',
    { skip: workingCompiler ? false : 'AVR GCC is not available' },
    () => {
        withTempDirectory(directory => {
            fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
            fs.writeFileSync(path.join(directory, 'src', 'main.c'), INLINE_ASM_SOURCE);
            fs.writeFileSync(
                path.join(directory, 'sclang.project.json'),
                JSON.stringify({
                    name: 'demo',
                    mcu: 'atmega328p',
                    sources: ['src/*.c'],
                    compilerFlags: ['-DF_CPU=12000000UL']
                })
            );

            const result = runCli([
                ...compilerArguments(),
                '--project', 'sclang.project.json'
            ], directory);
            assert.equal(result.code, 0, result.stderr);
            assert.match(result.stdout, /Input: project "demo" \(1 source\)/);
            assert.match(result.stdout, /F_CPU: 12000000 Hz \(from project manifest: -DF_CPU=12000000UL\)/);
            assert.match(result.stdout, /Blocking regions: 1 \(outermost 1, nested 0\)/);
        });
    }
);

test(
    'compilation failures are printed to stderr',
    { skip: workingCompiler ? false : 'AVR GCC is not available' },
    () => {
        withTempDirectory(directory => {
            fs.writeFileSync(path.join(directory, 'broken.c'), '#error forced failure\n');
            const result = runCli([
                ...compilerArguments(),
                '--mcu', 'atmega328p',
                'broken.c'
            ], directory);
            assert.equal(result.code, 1);
            assert.match(result.stderr, /compilation failed for/);
            assert.match(result.stderr, /forced failure|#error/);
        });
    }
);
