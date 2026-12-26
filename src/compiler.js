'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function expandHome(value) {
    const text = String(value || '').trim();
    if (!text) {
        return '';
    }
    if (text === '~') {
        return os.homedir();
    }
    if (text.startsWith('~/') || text.startsWith('~\\')) {
        return path.join(os.homedir(), text.slice(2));
    }
    return text;
}

function defaultToolchainPath() {
    return process.platform === 'win32'
        ? 'C:\\sclang-toolchain'
        : path.join(os.homedir(), 'sclang-toolchain');
}

function executableName(name) {
    return process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
        ? `${name}.exe`
        : name;
}

function pathKey(environment) {
    return Object.keys(environment).find(key => key.toLowerCase() === 'path') || 'PATH';
}

function findOnPath(name) {
    const environment = process.env;
    const directories = String(environment[pathKey(environment)] || '')
        .split(path.delimiter)
        .filter(Boolean);
    const extensions = process.platform === 'win32'
        ? String(environment.PATHEXT || '.EXE;.CMD;.BAT;.COM')
            .split(';')
            .filter(Boolean)
        : [''];

    let names;
    if (process.platform === 'win32') {
        names = path.extname(name)
            ? [name]
            : extensions.map(extension => name + extension);
    } else {
        names = [name];
    }

    for (const directory of directories) {
        for (const candidateName of names) {
            const candidate = path.join(directory, candidateName);
            try {
                if (fs.statSync(candidate).isFile()) {
                    return candidate;
                }
            } catch (error) {
                // Keep searching.
            }
        }
    }
    return undefined;
}

function resolveAvrGcc(options) {
    const settings = options || {};
    const explicit = String(settings.avrGcc || process.env.AVR_GCC || '').trim();

    if (explicit) {
        const expanded = expandHome(explicit);
        let candidate;
        if (path.isAbsolute(expanded) || expanded.includes('/') || expanded.includes('\\')) {
            candidate = path.resolve(expanded);
            try {
                if (!fs.statSync(candidate).isFile()) {
                    throw new Error('not a file');
                }
            } catch (error) {
                throw new Error(`avr-gcc not found: ${candidate}`);
            }
        } else {
            candidate = findOnPath(expanded);
            if (!candidate) {
                throw new Error(`avr-gcc not found on PATH: ${expanded}`);
            }
        }
        return {
            command: candidate,
            path: candidate,
            directory: path.dirname(candidate)
        };
    }

    const onPath = findOnPath(executableName('avr-gcc'));
    if (onPath) {
        return {
            command: onPath,
            path: onPath,
            directory: path.dirname(onPath)
        };
    }

    const toolchain = defaultToolchainPath();
    const candidates = [
        path.join(toolchain, 'bin', executableName('avr-gcc')),
        path.join(toolchain, executableName('avr-gcc'))
    ];
    const fallback = candidates.find(candidate => fs.existsSync(candidate));
    if (fallback) {
        return {
            command: fallback,
            path: fallback,
            directory: path.dirname(fallback)
        };
    }

    throw new Error(
        'avr-gcc not found. Add it to PATH, install the StainlessC toolchain, ' +
        'or pass --avr-gcc <path>.'
    );
}

function resolveMsys2Bin(options) {
    const settings = options || {};
    const explicit = String(settings.msys2Bin || process.env.MSYS2_BIN || '').trim();
    if (explicit) {
        const expanded = path.resolve(expandHome(explicit));
        try {
            if (!fs.statSync(expanded).isDirectory()) {
                throw new Error('not a directory');
            }
        } catch (error) {
            throw new Error(`MSYS2 bin directory not found: ${expanded}`);
        }
        return expanded;
    }

    if (process.platform === 'win32') {
        const fallback = 'C:\\msys64\\usr\\bin';
        if (fs.existsSync(fallback)) {
            return fallback;
        }
    }
    return undefined;
}

function buildEnvironment(compilerInfo, msys2BinPath) {
    const environment = { ...process.env };
    const key = pathKey(environment);
    const entries = [];
    if (compilerInfo && compilerInfo.directory) {
        entries.push(compilerInfo.directory);
    }
    if (process.platform === 'win32' && msys2BinPath) {
        entries.push(msys2BinPath);
    }
    if (environment[key]) {
        entries.push(environment[key]);
    }
    environment[key] = entries.filter(Boolean).join(path.delimiter);
    return environment;
}

function buildAssemblyArguments(options) {
    const {
        mcu,
        optimization,
        includeDirectories,
        flags,
        sourcePath,
        outputPath
    } = options;
    return [
        '-x', 'c',
        `-mmcu=${mcu}`,
        optimization,
        '-Wall',
        '-fdiagnostics-color=never',
        ...(includeDirectories || []).map(directory => `-I${directory}`),
        ...(flags || []),
        '-g1',
        '-S',
        sourcePath,
        '-o', outputPath
    ];
}

function runCompiler(compilerInfo, args, options) {
    const settings = options || {};
    const result = childProcess.spawnSync(compilerInfo.command, args, {
        cwd: settings.cwd,
        env: settings.env,
        input: settings.input,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024
    });
    if (result.error) {
        throw new Error(`cannot run ${compilerInfo.command}: ${result.error.message}`);
    }
    return {
        status: result.status,
        stdout: result.stdout || '',
        stderr: result.stderr || ''
    };
}

function parseAvrVectorMacros(output) {
    const vectors = {};
    const add = (number, name) => {
        if (!vectors[number]) {
            vectors[number] = name;
        } else if (!vectors[number].split('/').includes(name)) {
            vectors[number] += `/${name}`;
        }
    };

    for (const line of String(output || '').split(/\r?\n/)) {
        let match = /^#define\s+([A-Za-z_][A-Za-z0-9_]*_vect)\s+_VECTOR\s*\(\s*(\d+)\s*\)/.exec(line);
        if (match) {
            add(match[2], match[1]);
            continue;
        }
        match = /^#define\s+([A-Za-z_][A-Za-z0-9_]*)_vect_num\s+(\d+)\b/.exec(line);
        if (match) {
            add(match[2], `${match[1]}_vect`);
        }
    }
    return vectors;
}

function queryAvrVectorNames(compilerInfo, mcu, options) {
    const settings = options || {};
    const result = runCompiler(
        compilerInfo,
        [
            `-mmcu=${mcu}`,
            '-E', '-dM',
            '-x', 'c',
            '-include', 'avr/io.h',
            '-'
        ],
        {
            cwd: settings.cwd,
            env: settings.env,
            input: ''
        }
    );
    if (result.status !== 0) {
        throw new Error(
            result.stderr.trim() ||
            `avr-gcc exited with code ${result.status} while querying vectors`
        );
    }
    return parseAvrVectorMacros(result.stdout);
}

module.exports = {
    expandHome,
    defaultToolchainPath,
    findOnPath,
    resolveAvrGcc,
    resolveMsys2Bin,
    buildEnvironment,
    buildAssemblyArguments,
    runCompiler,
    parseAvrVectorMacros,
    queryAvrVectorNames
};
