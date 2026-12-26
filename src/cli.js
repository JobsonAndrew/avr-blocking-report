'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const blockingReport = require('./blockingReport');
const compiler = require('./compiler');
const project = require('./project');
const packageJson = require('../package.json');

const SOURCE_EXTENSIONS = new Set(['.c', '.scl', '.sclang']);
const SKIPPED_DIRECTORIES = new Set(['.git', '.vs', 'node_modules']);

const HELP_TEXT = `Usage: avr-blocking-report [options] <source-or-directory>...

Measures minimum and maximum size and interrupt delay of generated
SREG-masking regions (in rX,__SREG__; cli ... out __SREG__,rX) in AVR8 code.

Options:
  --mcu <name>              Target AVR MCU (required unless the manifest has one)
  --f-cpu <value>           Add -DF_CPU=<value> to compiler and report
  --optimization <flag>     Optimization flag (default: -Os)
  -I, --include <dir>       Add an include directory (repeatable)
  -D, --define <macro>      Add a preprocessor definition (repeatable)
      --cflag <flag>        Pass an arbitrary flag to avr-gcc (repeatable)
      --project <file>      Analyze sources from a sclang.project.json manifest
      --avr-gcc <path>      Use the specified avr-gcc executable
      --msys2-bin <dir>     MSYS2 runtime bin directory on Windows
  -h, --help                Show this help
  -V, --version             Show the version

A directory argument is scanned recursively for .c, .scl and .sclang files.
AVR_GCC and MSYS2_BIN are accepted as environment variable fallbacks.

Only regions with SREG save/restore are recognized; plain cli()/sei() sections
are not detected.
`;

function parseArguments(argv) {
    const args = Array.isArray(argv) ? argv : [];
    const options = {
        help: false,
        version: false,
        mcu: undefined,
        optimization: undefined,
        includeDirectories: [],
        cliFlags: [],
        avrGcc: undefined,
        msys2Bin: undefined,
        project: undefined,
        sources: []
    };
    let stopOptions = false;

    function takeValue(name, inline, index) {
        if (inline !== undefined) {
            if (!inline) {
                throw new Error(`Option ${name} requires a value.`);
            }
            return { value: inline, index };
        }
        if (index + 1 >= args.length) {
            throw new Error(`Option ${name} requires a value.`);
        }
        return { value: args[index + 1], index: index + 1 };
    }

    for (let index = 0; index < args.length; index++) {
        const argument = args[index];

        if (stopOptions) {
            options.sources.push(argument);
            continue;
        }
        if (argument === '--') {
            stopOptions = true;
            continue;
        }
        if (argument === '--help' || argument === '-h') {
            options.help = true;
            continue;
        }
        if (argument === '--version' || argument === '-V') {
            options.version = true;
            continue;
        }

        if (argument.startsWith('--')) {
            const equals = argument.indexOf('=');
            const name = equals === -1 ? argument : argument.slice(0, equals);
            const inline = equals === -1 ? undefined : argument.slice(equals + 1);

            switch (name) {
            case '--mcu': {
                const result = takeValue(name, inline, index);
                options.mcu = result.value;
                index = result.index;
                break;
            }
            case '--optimization':
            case '--opt': {
                const result = takeValue(name, inline, index);
                options.optimization = result.value;
                index = result.index;
                break;
            }
            case '--f-cpu': {
                const result = takeValue(name, inline, index);
                options.cliFlags.push({
                    value: `-DF_CPU=${result.value}`,
                    source: '--f-cpu'
                });
                index = result.index;
                break;
            }
            case '--include': {
                const result = takeValue(name, inline, index);
                options.includeDirectories.push(result.value);
                index = result.index;
                break;
            }
            case '--define': {
                const result = takeValue(name, inline, index);
                options.cliFlags.push({
                    value: `-D${result.value}`,
                    source: '--define'
                });
                index = result.index;
                break;
            }
            case '--cflag': {
                const result = takeValue(name, inline, index);
                options.cliFlags.push({
                    value: result.value,
                    source: '--cflag'
                });
                index = result.index;
                break;
            }
            case '--avr-gcc': {
                const result = takeValue(name, inline, index);
                options.avrGcc = result.value;
                index = result.index;
                break;
            }
            case '--msys2-bin': {
                const result = takeValue(name, inline, index);
                options.msys2Bin = result.value;
                index = result.index;
                break;
            }
            case '--project': {
                const result = takeValue(name, inline, index);
                options.project = result.value;
                index = result.index;
                break;
            }
            default:
                throw new Error(`Unknown option: ${name}`);
            }
            continue;
        }

        if (argument === '-I') {
            const result = takeValue('-I', undefined, index);
            options.includeDirectories.push(result.value);
            index = result.index;
            continue;
        }
        if (argument.startsWith('-I') && argument.length > 2) {
            options.includeDirectories.push(argument.slice(2));
            continue;
        }

        if (argument === '-D') {
            const result = takeValue('-D', undefined, index);
            options.cliFlags.push({
                value: `-D${result.value}`,
                source: '-D'
            });
            index = result.index;
            continue;
        }
        if (argument.startsWith('-D') && argument.length > 2) {
            options.cliFlags.push({
                value: `-D${argument.slice(2)}`,
                source: '-D'
            });
            continue;
        }

        if (argument.startsWith('-')) {
            throw new Error(`Unknown option: ${argument}`);
        }
        options.sources.push(argument);
    }

    return options;
}

function collectSourceFiles(directory, result) {
    let entries;
    try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
        throw new Error(`Cannot read directory ${directory}: ${error.message}`);
    }

    for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!SKIPPED_DIRECTORIES.has(entry.name)) {
                collectSourceFiles(fullPath, result);
            }
        } else if (entry.isFile()) {
            const extension = path.extname(entry.name).toLowerCase();
            if (SOURCE_EXTENSIONS.has(extension)) {
                result.push(fullPath);
            }
        }
    }
}

function expandInputPaths(inputs, cwd) {
    const baseDirectory = cwd || process.cwd();
    const result = new Set();

    for (const input of inputs) {
        const resolved = path.resolve(baseDirectory, input);
        let stat;
        try {
            stat = fs.statSync(resolved);
        } catch (error) {
            throw new Error(`Cannot access ${input}: ${error.message}`);
        }

        if (stat.isDirectory()) {
            const found = [];
            collectSourceFiles(resolved, found);
            if (found.length === 0) {
                throw new Error(
                    `No .c, .scl or .sclang files found in ${input}.`
                );
            }
            for (const file of found) {
                result.add(file);
            }
        } else if (stat.isFile()) {
            const extension = path.extname(resolved).toLowerCase();
            if (!SOURCE_EXTENSIONS.has(extension)) {
                throw new Error(
                    `Unsupported source file type: ${input}. ` +
                    'Supported extensions are .c, .scl and .sclang.'
                );
            }
            result.add(resolved);
        } else {
            throw new Error(`Not a file or directory: ${input}`);
        }
    }

    return Array.from(result).sort((a, b) => a.localeCompare(b));
}

function resolveTarget(options, cwd) {
    const baseDirectory = cwd || process.cwd();

    if (options.project && options.sources.length > 0) {
        throw new Error(
            'Do not combine --project with positional source paths.'
        );
    }

    if (options.project) {
        const manifestPath = path.resolve(baseDirectory, options.project);
        const manifest = project.loadManifest(manifestPath);
        const sources = project.expandSources(manifest.directory, manifest.sources);
        const mcu = String(options.mcu || manifest.mcu || '').trim();
        if (!mcu) {
            throw new Error(
                'MCU is required: pass --mcu or set "mcu" in the project manifest.'
            );
        }

        const optimization = options.optimization || manifest.optimization || '-Os';
        const flagEntries = [
            ...manifest.compilerFlags.map(value => ({
                value,
                source: 'project manifest'
            })),
            ...options.cliFlags
        ];
        const includeDirectories = [
            ...manifest.includeDirectories.map(directory =>
                path.resolve(manifest.directory, directory)
            ),
            ...options.includeDirectories.map(directory =>
                path.resolve(baseDirectory, directory)
            )
        ];

        return {
            mcu,
            optimization,
            flagEntries,
            includeDirectories,
            sources,
            cwd: manifest.directory,
            label: `project "${manifest.name}" (${sources.length} source${sources.length === 1 ? '' : 's'})`,
            avrGcc: options.avrGcc,
            msys2Bin: options.msys2Bin
        };
    }

    if (options.sources.length === 0) {
        throw new Error(
            'No source files or directories specified. Use --help for usage.'
        );
    }
    const mcu = String(options.mcu || '').trim();
    if (!mcu) {
        throw new Error('MCU is required: pass --mcu <name>.');
    }

    const sources = expandInputPaths(options.sources, baseDirectory);
    const includeDirectories = options.includeDirectories.map(directory =>
        path.resolve(baseDirectory, directory)
    );
    const label = sources.length === 1
        ? path.basename(sources[0])
        : `${sources.length} source files`;

    return {
        mcu,
        optimization: options.optimization || '-Os',
        flagEntries: options.cliFlags,
        includeDirectories,
        sources,
        cwd: baseDirectory,
        label,
        avrGcc: options.avrGcc,
        msys2Bin: options.msys2Bin
    };
}

function analyzeTarget(target) {
    const compilerInfo = compiler.resolveAvrGcc({
        avrGcc: target.avrGcc
    });
    const msys2Bin = compiler.resolveMsys2Bin({
        msys2Bin: target.msys2Bin
    });
    const environment = compiler.buildEnvironment(compilerInfo, msys2Bin);
    const fCpuInfo = blockingReport.extractFcpu(target.flagEntries);
    const flags = target.flagEntries.map(entry => entry.value);
    const tempDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'avr-blocking-report-')
    );
    const assemblies = [];

    try {
        for (let index = 0; index < target.sources.length; index++) {
            const sourcePath = target.sources[index];
            const outputPath = path.join(tempDirectory, `source-${index}.s`);
            const args = compiler.buildAssemblyArguments({
                mcu: target.mcu,
                optimization: target.optimization,
                includeDirectories: target.includeDirectories,
                flags,
                sourcePath,
                outputPath
            });
            const result = compiler.runCompiler(compilerInfo, args, {
                cwd: target.cwd,
                env: environment
            });
            if (result.status !== 0) {
                const details = [result.stderr, result.stdout]
                    .filter(Boolean)
                    .join('\n')
                    .trim();
                throw new Error(
                    `compilation failed for ${sourcePath}` +
                    (details ? `:\n${details}` : '')
                );
            }
            assemblies.push({
                file: sourcePath,
                text: fs.readFileSync(outputPath, 'utf8')
            });
        }
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }

    const analysis = blockingReport.analyzeBlockingFiles(assemblies, {
        fCpuInfo
    });
    let vectorNames;
    const usesVectors = analysis.regions.some(region =>
        /^__vector_\d+(?:\..*)?$/.test(region.functionName)
    );
    if (usesVectors) {
        try {
            vectorNames = compiler.queryAvrVectorNames(
                compilerInfo,
                target.mcu,
                {
                    cwd: target.cwd,
                    env: environment
                }
            );
        } catch (error) {
            vectorNames = undefined;
        }
    }
    return blockingReport.formatBlockingReport(analysis, {
        target: `${target.mcu}, ${target.optimization}`,
        label: target.label,
        baseDirectory: target.cwd,
        vectorNames
    });
}

function main(argv, io) {
    const output = io || {};
    const stdout = output.stdout || process.stdout;
    const stderr = output.stderr || process.stderr;
    const cwd = output.cwd || process.cwd();

    try {
        const options = parseArguments(argv);
        if (options.help) {
            stdout.write(HELP_TEXT);
            return 0;
        }
        if (options.version) {
            stdout.write(`${packageJson.version}\n`);
            return 0;
        }
        const target = resolveTarget(options, cwd);
        const lines = analyzeTarget(target);
        stdout.write(`${lines.join('\n')}\n`);
        return 0;
    } catch (error) {
        stderr.write(`avr-blocking-report: ${error.message}\n`);
        return 1;
    }
}

module.exports = {
    parseArguments,
    expandInputPaths,
    resolveTarget,
    main
};
