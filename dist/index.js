#!/usr/bin/env node
// ZZ Language Compiler CLI
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { execFileSync } from "child_process";
import { Lexer, TokenType } from "./lexer.js";
import { Parser } from "./parser.js";
import { TypeChecker } from "./typechecker.js";
import { CodeGenerator } from "./codegen.js";
import { CompTimeEvaluator } from "./evaluator.js";
import { ZZError } from "./errors.js";
import { ZZRepl } from "./repl.js";
// Scan tokens for struct/enum/trait names (same logic as Parser.collectTypeNames)
function collectTypeNamesFromTokens(tokens) {
    const structNames = new Set();
    const enumNames = new Set();
    const traitNames = new Set();
    for (let i = 0; i < tokens.length - 1; i++) {
        if (tokens[i].type === TokenType.ENUM && tokens[i + 1].type === TokenType.IDENTIFIER) {
            enumNames.add(tokens[i + 1].value);
        }
        else if (tokens[i].type === TokenType.STRUCT && tokens[i + 1].type === TokenType.IDENTIFIER) {
            structNames.add(tokens[i + 1].value);
        }
        else if (tokens[i].type === TokenType.TRAIT && tokens[i + 1].type === TokenType.IDENTIFIER) {
            traitNames.add(tokens[i + 1].value);
        }
    }
    return { structNames, enumNames, traitNames };
}
// Extract exported type information from a parsed .zz AST
function extractExportedTypes(ast) {
    const info = {
        functions: new Map(),
        variables: new Map(),
        structs: new Map(),
        enums: new Map(),
        enumInfo: new Map(),
        traits: new Map(),
        visibleStructs: new Map(),
        visibleEnums: new Map(),
    };
    for (const stmt of ast.statements) {
        switch (stmt.type) {
            case 'FunctionDeclaration':
                if (stmt.exported) {
                    info.functions.set(stmt.name, {
                        parameters: stmt.parameters,
                        returnType: stmt.returnType,
                        typeParameters: stmt.typeParameters.length > 0 ? stmt.typeParameters : undefined,
                    });
                }
                break;
            case 'VariableDeclaration':
                if (stmt.exported) {
                    info.variables.set(stmt.name, {
                        dataType: stmt.dataType,
                        mutability: stmt.mutability,
                    });
                }
                break;
            case 'StructDeclaration': {
                const structInfo = {
                    fields: stmt.fields,
                    typeParameters: stmt.typeParameters.length > 0 ? stmt.typeParameters : undefined,
                    methods: stmt.methods.map((m) => ({ name: m.name, parameters: m.parameters, returnType: m.returnType })),
                    traitImplements: stmt.traitImplements,
                };
                info.visibleStructs.set(stmt.name, structInfo);
                if (stmt.exported) {
                    info.structs.set(stmt.name, structInfo);
                }
                break;
            }
            case 'EnumDeclaration': {
                const enumInfo = { payloads: stmt.payloads, typeParameters: stmt.typeParameters };
                info.visibleEnums.set(stmt.name, { variants: stmt.variants, ...enumInfo });
                if (stmt.exported) {
                    info.enums.set(stmt.name, stmt.variants);
                    info.enumInfo.set(stmt.name, enumInfo);
                }
                break;
            }
            case 'TraitDeclaration':
                if (stmt.exported) {
                    info.traits.set(stmt.name, { methods: stmt.methods });
                }
                break;
        }
    }
    return info;
}
// std modules that only work in Node
const NODE_ONLY_STD = new Set(["fs", "os", "path", "proc", "server"]);
// Find import statements in a token stream (before parsing: the parser needs imported type names)
function scanImports(tokens) {
    const refs = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i].type;
        if (t !== TokenType.IMPORT && t !== TokenType.IMPORT_UNSAFE)
            continue;
        let j = i + 1;
        while (j < tokens.length && tokens[j].type !== TokenType.EQUALS && tokens[j].type !== TokenType.NEWLINE)
            j++;
        if (tokens[j]?.type !== TokenType.EQUALS)
            continue;
        j++;
        if (j >= tokens.length)
            continue;
        let source;
        let kind = "relative";
        if (tokens[j].type === TokenType.STRING_LITERAL) {
            source = tokens[j].value;
        }
        else if (tokens[j].type === TokenType.IDENTIFIER) {
            const parts = [tokens[j].value];
            while (j + 1 < tokens.length && tokens[j + 1].type === TokenType.SLASH) {
                j += 2;
                if (j < tokens.length && tokens[j].type === TokenType.IDENTIFIER)
                    parts.push(tokens[j].value);
            }
            source = parts.join('/');
            if (source.startsWith("std/"))
                kind = "std";
            else if (source.startsWith("pkg/"))
                kind = "pkg";
            else
                continue; // the parser reports unknown prefixes
        }
        else {
            continue;
        }
        refs.push({ source, kind, unsafe: t === TokenType.IMPORT_UNSAFE, line: tokens[i].line });
    }
    return refs;
}
// Compiles a module and (recursively, depth-first) everything it imports. Each imported module is
// parsed, typechecked and generated; its .js is written only when the content changes.
class ModuleGraph {
    opts;
    modules = new Map();
    failed = new Set(); // modules that failed to compile (errors already reported)
    stack = [];
    copies = new Map(); // browser target: JS files to copy (from -> to)
    errors = [];
    constructor(opts) {
        this.opts = opts;
    }
    display(p) {
        return path.relative(process.cwd(), p) || p;
    }
    // Where a module's compiled .js is written
    outPathFor(zzPath, kind) {
        const { opts } = this;
        if (kind === "entry")
            return opts.entryOut;
        if (opts.outDir) {
            if (kind === "std")
                return path.join(opts.outDir, "__std", path.basename(zzPath, ".zz") + ".js");
            return this.browserPathFor(zzPath.replace(/\.zz$/, ".js"));
        }
        if (kind === "pkg") {
            return path.join(path.dirname(opts.entryOut), "pkg", path.basename(zzPath, ".zz") + ".js");
        }
        return zzPath.replace(/\.zz$/, ".js");
    }
    // --outdir: files under the entry's directory keep their relative layout; others go to _lib/
    browserPathFor(file) {
        const entryDir = path.dirname(this.opts.entryZz);
        const rel = path.relative(entryDir, file);
        if (!rel.startsWith("..") && !path.isAbsolute(rel))
            return path.join(this.opts.outDir, rel);
        const safe = rel.split(path.sep).map((seg) => (seg === ".." ? "_" : seg)).join("/");
        return path.join(this.opts.outDir, "_lib", safe);
    }
    zzPathFor(ref, fromDir) {
        if (ref.kind === "std")
            return path.join(this.opts.stdLibDir, ref.source.replace(/^std\//, "") + ".zz");
        if (ref.kind === "pkg")
            return path.join(fromDir, "pkg", ref.source.replace(/^pkg\//, "") + ".zz");
        return path.resolve(fromDir, ref.source.replace(/\.(js|zz)$/, "") + ".zz");
    }
    relSpecifier(fromFile, toFile) {
        let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join("/");
        if (!rel.startsWith("."))
            rel = "./" + rel;
        return rel;
    }
    // Load and compile a module and its imports. Returns null on error (see this.errors).
    load(zzPath, kind, source) {
        const existing = this.modules.get(zzPath);
        if (existing)
            return existing;
        if (this.failed.has(zzPath))
            return null;
        const cycleStart = this.stack.indexOf(zzPath);
        if (cycleStart !== -1) {
            const cycle = [...this.stack.slice(cycleStart), zzPath].map((p) => this.display(p)).join(" -> ");
            this.errors.push(`Import cycle: ${cycle}. Move the shared parts into a module both can import.`);
            return null;
        }
        this.stack.push(zzPath);
        try {
            const record = this.compileModule(zzPath, kind, source ?? fs.readFileSync(zzPath, "utf-8"));
            if (!record)
                this.failed.add(zzPath);
            return record;
        }
        finally {
            this.stack.pop();
        }
    }
    compileModule(zzPath, kind, source) {
        const { opts } = this;
        const dir = path.dirname(zzPath);
        const record = { zzPath, kind, outPath: this.outPathFor(zzPath, kind) };
        const where = kind === "entry" ? "" : `In ${this.display(zzPath)}: `;
        const tokens = new Lexer(source).tokenize();
        // 1. Imports first (depth-first)
        const structNames = new Set();
        const enumNames = new Set();
        const traitNames = new Set();
        const moduleTypes = new Map();
        const bySource = new Map(); // import source -> module (safe, and unsafe .zz)
        const unsafeJs = new Map(); // unsafe import source -> target JS path (relative imports)
        let failed = false;
        for (const ref of scanImports(tokens)) {
            if (ref.kind === "std" && opts.target === "browser" && NODE_ONLY_STD.has(ref.source.replace(/^std\//, ""))) {
                this.errors.push(`${where}'${ref.source}' only works in Node, not in the browser (line ${ref.line}).`);
                failed = true;
                continue;
            }
            const childZz = this.zzPathFor(ref, dir);
            const zzExists = fs.existsSync(childZz);
            if (ref.unsafe) {
                if (ref.kind !== "relative" || !/^[./]/.test(ref.source))
                    continue; // bare specifier
                if (zzExists) {
                    // <-! from a .zz module: compile it, use it untyped
                    const child = this.load(childZz, "relative");
                    if (!child) {
                        failed = true;
                        continue;
                    }
                    bySource.set(ref.source, child);
                }
                else {
                    unsafeJs.set(ref.source, path.resolve(dir, ref.source.replace(/\.js$/, "") + ".js"));
                }
                continue;
            }
            if (!zzExists) {
                if (ref.kind === "pkg") {
                    this.errors.push(`${where}Package module not found: "${ref.source}". Expected file at ${this.display(childZz)} (line ${ref.line}).`);
                }
                else {
                    this.errors.push(`${where}Safe import (<-) requires a .zz module, but no .zz file found for "${ref.source}". Use <-! for JavaScript module imports (line ${ref.line}).`);
                }
                failed = true;
                continue;
            }
            // Type names declared in the imported module (the parser needs them)
            const childTokens = new Lexer(fs.readFileSync(childZz, "utf-8")).tokenize();
            const names = collectTypeNamesFromTokens(childTokens);
            names.structNames.forEach((n) => structNames.add(n));
            names.enumNames.forEach((n) => enumNames.add(n));
            names.traitNames.forEach((n) => traitNames.add(n));
            const child = this.load(childZz, ref.kind);
            if (!child) {
                failed = true;
                continue;
            }
            bySource.set(ref.source, child);
            moduleTypes.set(ref.source, child.info);
        }
        if (failed)
            return null;
        // 2. Parse, typecheck, evaluate compile-time code
        let ast;
        try {
            ast = new Parser(tokens, { structNames, enumNames, traitNames }).parse();
        }
        catch (e) {
            this.errors.push(e instanceof ZZError ? where + e.format(source) : `${where}${e.message}`);
            return null;
        }
        const typeErrors = new TypeChecker(moduleTypes).check(ast, source);
        if (typeErrors.length > 0) {
            this.errors.push(...typeErrors.map((e) => where + e));
            return null;
        }
        const evalErrors = new CompTimeEvaluator(dir, zzPath).evaluate(ast);
        if (evalErrors.length > 0) {
            this.errors.push(...evalErrors.map((e) => where + e));
            return null;
        }
        // 3. Generate
        const spawnTarget = opts.outDir ? path.join(opts.outDir, "__std", "spawn.js") : path.join(opts.stdLibDir, "spawn.js");
        const codeGen = new CodeGenerator({
            sourceDir: dir,
            outputDir: path.dirname(record.outPath),
            stdLibDir: opts.stdLibDir,
            spawnImport: this.relSpecifier(record.outPath, spawnTarget),
            resolveImport: (stmt) => {
                const child = bySource.get(stmt.source);
                if (child)
                    return this.relSpecifier(record.outPath, child.outPath);
                const jsFile = unsafeJs.get(stmt.source);
                if (jsFile && opts.outDir) {
                    const dest = this.browserPathFor(jsFile);
                    this.copies.set(jsFile, dest);
                    return this.relSpecifier(record.outPath, dest);
                }
                return undefined;
            },
            importedSync: (stmt) => (stmt.isUnsafe ? undefined : bySource.get(stmt.source)?.sync),
            lineMarkers: opts.lineMarkers,
            sourceFile: zzPath,
        });
        record.js = codeGen.generate(ast);
        record.sync = codeGen.getSyncExports(ast);
        record.info = extractExportedTypes(ast);
        if (codeGen.usesSpawn() && opts.outDir) {
            this.copies.set(path.join(opts.stdLibDir, "spawn.js"), spawnTarget);
        }
        this.modules.set(zzPath, record);
        return record;
    }
    // Write every compiled dependency (not the entry) whose output changed, and copy plain JS files
    writeDependencies() {
        for (const record of this.modules.values()) {
            if (record.kind === "entry" || record.js === undefined)
                continue;
            writeIfChanged(record.outPath, record.js);
        }
        for (const [from, to] of this.copies) {
            if (!fs.existsSync(from)) {
                this.errors.push(`Imported JS file not found: ${this.display(from)}`);
                continue;
            }
            writeIfChanged(to, fs.readFileSync(from, "utf-8"));
        }
    }
}
function writeIfChanged(file, content) {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf-8") === content)
        return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}
function compileEntry(source, opts) {
    const graph = new ModuleGraph(opts);
    const entry = graph.load(opts.entryZz, "entry", source);
    if (!entry || graph.errors.length > 0) {
        return { js: "", errors: graph.errors.length > 0 ? graph.errors : ["Compilation failed"] };
    }
    graph.writeDependencies();
    if (graph.errors.length > 0)
        return { js: "", errors: graph.errors };
    return { js: entry.js, errors: [] };
}
async function main() {
    const args = process.argv.slice(2);
    if (args.includes("--repl")) {
        const repl = new ZZRepl();
        await repl.run();
        process.exit(0);
    }
    if (args.length === 0) {
        console.log("ZZ Language Compiler v0.1.0");
        console.log("Usage: zz <file.zz> [options]");
        console.log("");
        console.log("Options:");
        console.log("  --run      Compile and run the program");
        console.log("  --output   Output compiled JS to specific file");
        console.log("  --stdout   Print compiled JS to stdout (instead of file)");
        console.log("  --ast      Print the AST (for debugging)");
        console.log("  --outdir   Write the program and all its modules under DIR");
        console.log("             (std goes to DIR/__std, modules outside the entry's folder to DIR/_lib,");
        console.log("             imported .js files are copied)");
        console.log("  --target   node (default) or browser (rejects Node-only std modules; needs --outdir)");
        console.log("  --line-markers  Tag generated statements with /*zz:LINE*/ (maps JS lines back to .zz)");
        console.log("  --repl     Start interactive REPL");
        console.log("");
        console.log("By default, compiles to ./compiled/<filename>.js");
        process.exit(0);
    }
    const filename = args[0];
    const runFlag = args.includes("--run");
    const astFlag = args.includes("--ast");
    const stdoutFlag = args.includes("--stdout");
    const outputIndex = args.indexOf("--output");
    const explicitOutput = outputIndex !== -1 ? args[outputIndex + 1] : null;
    const outdirIndex = args.indexOf("--outdir");
    const outDir = outdirIndex !== -1 ? path.resolve(args[outdirIndex + 1]) : undefined;
    const lineMarkers = args.includes("--line-markers");
    const targetIndex = args.indexOf("--target");
    const target = targetIndex !== -1 ? args[targetIndex + 1] : "node";
    if (target !== "node" && target !== "browser") {
        console.error(`Error: unknown --target '${target}' (use node or browser)`);
        process.exit(1);
    }
    if (target === "browser" && !outDir) {
        console.error("Error: --target browser needs --outdir DIR");
        process.exit(1);
    }
    // Determine output file: explicit > default (compiled/<name>.js)
    const sourceDir = path.dirname(filename);
    const baseName = path.basename(filename, ".zz");
    const compiledDir = path.join(sourceDir, "compiled");
    const defaultOutput = path.join(compiledDir, `${baseName}.js`);
    const outputFile = outDir ? path.join(outDir, `${baseName}.js`) : explicitOutput || defaultOutput;
    // Compute the standard library directory (relative to the compiled compiler)
    const __filename_resolved = fileURLToPath(import.meta.url);
    const __dirname_resolved = path.dirname(__filename_resolved);
    const stdLibDir = path.resolve(__dirname_resolved, '..', 'std');
    // Compute absolute paths for code generation
    const absSourceDir = path.dirname(path.resolve(filename));
    const absOutputDir = path.dirname(path.resolve(outputFile));
    if (!fs.existsSync(filename)) {
        console.error(`Error: File not found: ${filename}`);
        process.exit(1);
    }
    const source = fs.readFileSync(filename, "utf-8");
    try {
        // For --ast flag, just print tokens and AST
        if (astFlag) {
            const lexer = new Lexer(source);
            const tokens = lexer.tokenize();
            console.log("=== Tokens ===");
            tokens.forEach((t) => console.log(`  ${t.type}: '${t.value}'`));
            const names = { structNames: new Set(), enumNames: new Set(), traitNames: new Set() };
            for (const ref of scanImports(tokens)) {
                if (ref.unsafe)
                    continue;
                const file = ref.kind === "std"
                    ? path.join(stdLibDir, ref.source.replace(/^std\//, "") + ".zz")
                    : ref.kind === "pkg"
                        ? path.join(absSourceDir, "pkg", ref.source.replace(/^pkg\//, "") + ".zz")
                        : path.resolve(absSourceDir, ref.source.replace(/\.(js|zz)$/, "") + ".zz");
                if (!fs.existsSync(file))
                    continue;
                const found = collectTypeNamesFromTokens(new Lexer(fs.readFileSync(file, "utf-8")).tokenize());
                found.structNames.forEach((n) => names.structNames.add(n));
                found.enumNames.forEach((n) => names.enumNames.add(n));
                found.traitNames.forEach((n) => names.traitNames.add(n));
            }
            const ast = new Parser(tokens, names).parse();
            console.log("\n=== AST ===");
            console.log(JSON.stringify(ast, null, 2));
            return;
        }
        // Where the entry's .js lives (imports are resolved relative to it).
        // With --stdout the output location is unknown: resolve as if it sat next to the source.
        const entryOut = stdoutFlag && !outDir ? path.join(absSourceDir, `${baseName}.js`) : path.resolve(outputFile);
        const { js, errors } = compileEntry(source, {
            stdLibDir,
            entryZz: path.resolve(filename),
            entryOut,
            target,
            outDir,
            lineMarkers,
        });
        if (errors.length > 0) {
            console.error("Compilation errors:");
            errors.forEach((e) => console.error(`  ${e}`));
            process.exit(1);
        }
        if (runFlag) {
            // Write to temp file in compiled dir and execute (eval can't handle ES module imports)
            const outDir = path.dirname(outputFile);
            if (!fs.existsSync(outDir)) {
                fs.mkdirSync(outDir, { recursive: true });
            }
            const tmpFile = path.join(outDir, `.zz_run_${baseName}.mjs`);
            try {
                fs.writeFileSync(tmpFile, js);
                execFileSync('node', [tmpFile], { stdio: 'inherit' });
            }
            finally {
                try {
                    fs.unlinkSync(tmpFile);
                }
                catch { }
            }
        }
        else if (stdoutFlag) {
            // Print to stdout
            console.log(js);
        }
        else {
            // Write to file (create compiled directory if needed)
            const outDir = path.dirname(outputFile);
            if (!fs.existsSync(outDir)) {
                fs.mkdirSync(outDir, { recursive: true });
            }
            fs.writeFileSync(outputFile, js);
            console.log(`Compiled to ${outputFile}`);
        }
    }
    catch (error) {
        if (error instanceof ZZError) {
            console.error(error.format(source));
        }
        else {
            console.error(`Compilation error: ${error.message}`);
        }
        process.exit(1);
    }
}
main();
