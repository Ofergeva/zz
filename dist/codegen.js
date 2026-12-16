// JavaScript Code Generator for ZZ Language
import * as path from "path";
import { isArrayType, isTupleType, isJType, isStructType, } from "./ast.js";
export class CodeGenerator {
    // Store function parameter info for named argument reordering
    functionParams = new Map();
    // Store struct field info for constructor argument reordering
    structFields = new Map();
    // Store struct method names to distinguish from UFCS
    structMethods = new Map();
    options;
    // Track whether any SpawnExpression exists (for auto-import)
    hasSpawn = false;
    // Track current struct context for field name checking
    currentStructFields = new Set();
    // Track variables that are struct instances (for method resolution)
    structInstanceVars = new Set();
    // Runtime helpers used by the generated code (emitted once at the top as `const __zz = {...}`)
    helpers = new Set();
    // Sync inference. Every ZZ function used to compile to an async JS function. Now a function
    // (or struct method, keyed "Struct.method") is async only if its body awaits something.
    // Decided by a fixed point: start with everything sync, generate, mark functions whose
    // output contains `await` (or a $js block) as async, repeat until nothing changes.
    localCallables = new Set();
    asyncCallables = new Set();
    importedSyncCallables = new Set();
    asyncChanged = false;
    bodyFrames = [];
    constructor(options) {
        this.options = options;
    }
    generate(program) {
        this.localCallables = this.collectCallables(program);
        this.asyncCallables.clear();
        for (let pass = 0; pass < 100; pass++) {
            this.asyncChanged = false;
            const output = this.generateOnce(program);
            if (!this.asyncChanged)
                return output;
        }
        throw new Error("Internal error: sync inference did not converge");
    }
    // Object literal key. Inside struct methods, keys that are also field names are quoted so the
    // field -> this.field rewrite (replaceFieldsWithThis) leaves them alone.
    objectKey(key) {
        if (!/^[A-Za-z_$][\w$]*$/.test(key) || this.currentStructFields.has(key))
            return JSON.stringify(key);
        return key;
    }
    objectFields(fields) {
        return fields.map((f) => `${this.objectKey(f.name)}: ${this.generateExpression(f.value)}`).join(", ");
    }
    // Does the generated code use the spawn runtime? (valid after generate())
    usesSpawn() {
        return this.hasSpawn;
    }
    // Exported functions and struct methods compiled as plain functions (valid after generate())
    getSyncExports(program) {
        const out = new Set();
        for (const stmt of program.statements) {
            if (stmt.type === "FunctionDeclaration" && stmt.exported && this.isSyncCallable(stmt.name)) {
                out.add(stmt.name);
            }
            if (stmt.type === "StructDeclaration" && stmt.exported) {
                for (const m of stmt.methods) {
                    if (this.isSyncCallable(`${stmt.name}.${m.name}`))
                        out.add(`${stmt.name}.${m.name}`);
                }
            }
        }
        return out;
    }
    // All function names (at any depth) and struct methods declared in this module
    collectCallables(program) {
        const out = new Set();
        const walk = (node) => {
            if (Array.isArray(node)) {
                node.forEach(walk);
                return;
            }
            if (!node || typeof node !== "object")
                return;
            if (node.type === "FunctionDeclaration")
                out.add(node.name);
            if (node.type === "StructDeclaration") {
                for (const m of node.methods)
                    out.add(`${node.name}.${m.name}`);
            }
            for (const key of Object.keys(node)) {
                if (key !== "evaluatedValue")
                    walk(node[key]);
            }
        };
        walk(program.statements);
        return out;
    }
    isSyncCallable(key) {
        if (this.localCallables.has(key))
            return !this.asyncCallables.has(key);
        return this.importedSyncCallables.has(key);
    }
    // After generating a callable's body: does it need to be async?
    finishCallable(key, body, frame) {
        const needsAsync = frame.js || /\bawait\b/.test(body);
        if (needsAsync && !this.asyncCallables.has(key)) {
            this.asyncCallables.add(key);
            this.asyncChanged = true;
        }
        return this.asyncCallables.has(key);
    }
    generateOnce(program) {
        this.functionParams.clear();
        this.structFields.clear();
        this.structMethods.clear();
        this.structInstanceVars.clear();
        this.helpers.clear();
        this.importedSyncCallables.clear();
        this.bodyFrames = [];
        this.hasSpawn = false;
        // Register built-in struct methods (Spawn)
        this.structMethods.set("Spawn", new Set(["onError"]));
        // First pass: collect struct info
        for (const statement of program.statements) {
            if (statement.type === "StructDeclaration") {
                this.structFields.set(statement.name, statement.fields.map((f) => f.name));
                const methods = new Set(statement.methods.map((m) => m.name));
                this.structMethods.set(statement.name, methods);
            }
            else if (statement.type === "FunctionDeclaration") {
                // Functions may be called before they're declared: register parameter names up front
                this.functionParams.set(statement.name, statement.parameters.map((p) => p.name));
            }
        }
        const lines = [];
        for (const statement of program.statements) {
            lines.push(this.generateStatement(statement));
        }
        let output = lines.join("\n");
        if (this.helpers.size > 0) {
            output = this.generateHelpers() + "\n" + output;
        }
        if (this.hasSpawn) {
            // Calculate relative path from output to std/spawn.js
            let spawnImport;
            if (this.options?.spawnImport) {
                spawnImport = `import { Spawn } from "${this.options.spawnImport}";`;
            }
            else if (this.options) {
                const absStdSpawn = path.join(this.options.stdLibDir, "spawn.js");
                const relPath = path.relative(this.options.outputDir, absStdSpawn);
                const normalized = relPath.split(path.sep).join("/");
                const importPath = normalized.startsWith(".") ? normalized : "./" + normalized;
                spawnImport = `import { Spawn } from "${importPath}";`;
            }
            else {
                spawnImport = `import { Spawn } from "./std/spawn.js";`;
            }
            output = spawnImport + "\n" + output;
        }
        if (this.options?.lineMarkers && this.options.sourceFile) {
            output = `// zz-source: ${this.options.sourceFile}\n` + output;
        }
        return output;
    }
    generateStatement(statement) {
        const code = this.generateStatementCode(statement);
        return this.marked(statement.line, code);
    }
    // /*zz:LINE*/ prefix when line markers are on (skipped for empty output and declarations of types)
    marked(line, code) {
        if (!this.options?.lineMarkers || !line || code === "")
            return code;
        return `/*zz:${line}*/ ${code}`;
    }
    generateStatementCode(statement) {
        switch (statement.type) {
            case "VariableDeclaration":
                return this.generateVariableDeclaration(statement);
            case "Assignment":
                return this.generateAssignment(statement);
            case "PrintStatement":
                return this.generatePrintStatement(statement);
            case "ErrorStatement":
                return this.generateErrorStatement(statement);
            case "ThrowStatement":
                return this.generateThrowStatement(statement);
            case "WhileStatement":
                return this.generateWhileStatement(statement);
            case "ForStatement":
                return this.generateForStatement(statement);
            case "ForEachStatement":
                return this.generateForEachStatement(statement);
            case "IfStatement":
                return this.generateIfStatement(statement);
            case "FunctionDeclaration":
                return this.generateFunctionDeclaration(statement);
            case "ExpressionStatement":
                return this.generateExpression(statement.expression) + ";";
            case "IndexAssignment":
                return this.generateIndexAssignment(statement);
            case "FieldAssignment":
                return this.generateFieldAssignment(statement);
            case "BreakStatement":
                return "break;";
            case "ContinueStatement":
                return "continue;";
            case "TryStatement":
                return this.generateTryStatement(statement);
            case "ImportStatement":
                return this.generateImportStatement(statement);
            case "IncrementStatement":
                return this.generateIncrementStatement(statement);
            case "CompoundAssignment":
                return this.generateCompoundAssignment(statement);
            case "EnumDeclaration":
                return this.generateEnumDeclaration(statement);
            case "StructDeclaration":
                return this.generateStructDeclaration(statement);
            case "MatchExpression":
                return this.generateMatchExpression(statement);
            case "JSBlockStatement":
                // Injected JS that awaits or looks like it produces a promise keeps the enclosing function
                // async. (`await` is caught by the body scan; this catches `return fetch(...)`-style code.)
                if (this.bodyFrames.length > 0 && /\bPromise\b|\.then\(|\bfetch\(/.test(statement.code)) {
                    this.bodyFrames[this.bodyFrames.length - 1].js = true;
                }
                return statement.code;
            case "CompTimeFunctionDeclaration":
                // Compile-time functions are not emitted to output
                return "";
            case "TraitDeclaration":
                // Traits are compile-time only, no runtime representation
                return "";
        }
    }
    // Unit variants are strings ('Red'); payload variants are constructors of frozen tagged objects:
    // Msg.Set("x") -> { $tag: 'Set', $0: "x" }
    generateEnumDeclaration(decl) {
        const payloads = decl.payloads ?? {};
        const variants = decl.variants
            .map((v) => {
            const payload = payloads[v];
            if (!payload)
                return `${v}: '${v}'`;
            const params = payload.map((_, i) => `$${i}`).join(", ");
            return `${v}: (${params}) => Object.freeze({ $tag: '${v}', ${params} })`;
        })
            .join(", ");
        const prefix = decl.exported ? "export " : "";
        return `${prefix}const ${decl.name} = Object.freeze({ ${variants} });`;
    }
    generateStructDeclaration(decl) {
        const prefix = decl.exported ? "export " : "";
        const fieldNames = decl.fields.map((f) => f.name).join(", ");
        // Constructor
        const constructorBody = decl.fields.map((f) => `    this.${f.name} = ${f.name};`).join("\n");
        // Methods
        const methods = decl.methods.map((m) => this.generateStructMethod(m, decl)).join("\n");
        return `${prefix}class ${decl.name} {
  constructor(${fieldNames}) {
${constructorBody}
  }
${methods}
}`;
    }
    generateStructMethod(method, structDecl) {
        const params = method.parameters.map((p) => p.name).join(", ");
        const isNonVoid = method.returnType !== "void";
        // Set current struct field context
        this.currentStructFields = new Set(structDecl.fields.map((f) => f.name));
        const frame = { js: false };
        this.bodyFrames.push(frame);
        // Generate body statements
        const bodyLines = method.body.map((s) => {
            // Replace field access with this.field
            const stmt = this.generateStatement(s);
            return "    " + this.replaceFieldsWithThis(stmt, structDecl);
        });
        // Add return statement if there's a final return expression
        if (method.returnExpression) {
            const returnExpr = this.generateExpression(method.returnExpression);
            const withThis = this.replaceFieldsWithThis(returnExpr, structDecl);
            bodyLines.push("    " + this.marked(method.returnExpression.line, "return " + withThis + ";"));
        }
        // Clear struct field context
        this.currentStructFields.clear();
        this.bodyFrames.pop();
        const body = bodyLines.join("\n");
        const isAsync = this.finishCallable(`${structDecl.name}.${method.name}`, body, frame);
        return `  ${isAsync ? "async " : ""}${method.name}(${params}) {\n${body}\n  }`;
    }
    replaceFieldsWithThis(code, structDecl) {
        // Replace field names with this.field
        // Be careful to only replace standalone identifiers, not parts of other words
        let result = code;
        for (const field of structDecl.fields) {
            // Match the field name as a standalone identifier (not part of another word)
            // Use negative lookbehind and lookahead to avoid matching parts of other identifiers
            // Not part of a longer name, not a quoted key, not a member access (x.field), but a spread (...field) is fine
            const regex = new RegExp(`(?<![a-zA-Z0-9_"'$])(?<![^.]\\.)${field.name}(?![a-zA-Z0-9_"'])`, "g");
            result = result.replace(regex, `this.${field.name}`);
        }
        return result;
    }
    generateTryStatement(stmt) {
        const tryBody = stmt.tryBody.map((s) => "  " + this.generateStatement(s)).join("\n");
        const catchBody = stmt.catchBody.map((s) => "  " + this.generateStatement(s)).join("\n");
        return `try {\n${tryBody}\n} catch (${stmt.catchVariable}) {\n${catchBody}\n}`;
    }
    generateImportStatement(stmt) {
        let resolvedPath;
        // Record which imported functions/methods are plain (sync) functions
        const syncNames = !stmt.isUnsafe ? this.options?.importedSync?.(stmt) : undefined;
        if (syncNames) {
            for (const spec of stmt.specifiers) {
                const local = spec.alias || spec.name;
                if (syncNames.has(spec.name))
                    this.importedSyncCallables.add(local);
                for (const name of syncNames) {
                    if (name.startsWith(spec.name + "."))
                        this.importedSyncCallables.add(local + name.slice(spec.name.length));
                }
            }
        }
        const custom = this.options?.resolveImport?.(stmt);
        if (custom !== undefined) {
            resolvedPath = custom;
        }
        else if (stmt.isUnsafe && stmt.importKind === "relative" && !/^[./]/.test(stmt.source)) {
            // Bare specifier (npm package, node:fs, https://...): leave untouched
            resolvedPath = stmt.source;
        }
        else if (this.options) {
            if (stmt.importKind === "std") {
                // std/string → <stdLibDir>/string → relative to outputDir
                const moduleName = stmt.source.replace(/^std\//, "");
                const absTarget = path.join(this.options.stdLibDir, moduleName);
                resolvedPath = path.relative(this.options.outputDir, absTarget);
            }
            else if (stmt.importKind === "pkg") {
                // pkg/name → ./pkg/name (always relative to outputDir)
                const moduleName = stmt.source.replace(/^pkg\//, "");
                resolvedPath = "./pkg/" + moduleName;
            }
            else {
                // "./lib/math" → resolve against sourceDir → relative to outputDir
                const absTarget = path.resolve(this.options.sourceDir, stmt.source);
                resolvedPath = path.relative(this.options.outputDir, absTarget);
            }
            // Ensure starts with ./ or ../
            if (!resolvedPath.startsWith(".")) {
                resolvedPath = "./" + resolvedPath;
            }
            // Normalize path separators for JS imports
            resolvedPath = resolvedPath.split(path.sep).join("/");
        }
        else {
            resolvedPath = stmt.source;
        }
        // Normalize extension: strip .js/.zz if present, always append .js (not for bare specifiers)
        if (custom === undefined && /^[./]/.test(resolvedPath)) {
            resolvedPath = resolvedPath.replace(/\.(js|zz)$/, "") + ".js";
        }
        if (stmt.namespace) {
            return `import * as ${stmt.namespace} from "${resolvedPath}";`;
        }
        const specifiers = stmt.specifiers
            .map((spec) => {
            if (spec.alias) {
                return `${spec.name} as ${spec.alias}`;
            }
            return spec.name;
        })
            .join(", ");
        return `import { ${specifiers} } from "${resolvedPath}";`;
    }
    generateIndexAssignment(stmt) {
        const array = this.wrapAwait(this.generateExpression(stmt.array));
        const index = this.generateExpression(stmt.index);
        const value = this.generateExpression(stmt.value);
        return `${array}[${index}] = ${value};`;
    }
    generateFieldAssignment(stmt) {
        const object = this.wrapAwait(this.generateExpression(stmt.object));
        const value = this.generateExpression(stmt.value);
        return `${object}.${stmt.field} = ${value};`;
    }
    generateVariableDeclaration(decl) {
        const exportPrefix = decl.exported ? "export " : "";
        const keyword = decl.mutability === "immutable" ? "const" : "let";
        let value = this.generateExpression(decl.value);
        if (isJType(decl.dataType) && decl.mutability === "immutable") {
            value = `Object.freeze(${value})`;
        }
        // Track struct instance variables for method resolution
        if (isStructType(decl.dataType)) {
            this.structInstanceVars.add(decl.name);
        }
        return `${exportPrefix}${keyword} ${decl.name} = ${value};`;
    }
    generateAssignment(assignment) {
        const value = this.generateExpression(assignment.value);
        return `${assignment.name} = ${value};`;
    }
    generateIncrementStatement(stmt) {
        return `${stmt.name}${stmt.operator};`;
    }
    generateCompoundAssignment(stmt) {
        const value = this.generateExpression(stmt.value);
        return `${stmt.name} ${stmt.operator} ${value};`;
    }
    generatePrintStatement(print) {
        const value = this.generateExpression(print.expression);
        return `console.log(${value});`;
    }
    generateErrorStatement(error) {
        const value = this.generateExpression(error.expression);
        return `console.error(${value});`;
    }
    generateThrowStatement(stmt) {
        const value = this.generateExpression(stmt.expression);
        return `throw ${value};`;
    }
    generateWhileStatement(stmt) {
        const condition = this.generateExpression(stmt.condition);
        const body = stmt.body.map((s) => "  " + this.generateStatement(s)).join("\n");
        return `while (${condition}) {\n${body}\n}`;
    }
    generateForStatement(stmt) {
        const start = this.generateExpression(stmt.start);
        const end = this.generateExpression(stmt.end);
        const v = stmt.variable;
        const body = stmt.body.map((s) => "  " + this.generateStatement(s)).join("\n");
        // Handle both forward (1..5) and reverse (5..1) loops
        return `for (let __start = ${start}, __end = ${end}, ${v} = __start; __start <= __end ? ${v} <= __end : ${v} >= __end; __start <= __end ? ${v}++ : ${v}--) {\n${body}\n}`;
    }
    generateForEachStatement(stmt) {
        const iterable = this.generateExpression(stmt.iterable);
        const v = stmt.variable;
        const body = stmt.body.map((s) => "  " + this.generateStatement(s)).join("\n");
        return `for (const ${v} of ${iterable}) {\n${body}\n}`;
    }
    generateIfStatement(stmt) {
        const lines = [];
        // if branch
        const ifCondition = this.generateExpression(stmt.ifBranch.condition);
        const ifBody = stmt.ifBranch.body.map((s) => "  " + this.generateStatement(s)).join("\n");
        lines.push(`if (${ifCondition}) {\n${ifBody}\n}`);
        // else-if branches
        for (const branch of stmt.elseIfBranches) {
            const condition = this.generateExpression(branch.condition);
            const body = branch.body.map((s) => "  " + this.generateStatement(s)).join("\n");
            lines.push(` else if (${condition}) {\n${body}\n}`);
        }
        // else branch
        if (stmt.elseBranch) {
            const body = stmt.elseBranch.map((s) => "  " + this.generateStatement(s)).join("\n");
            lines.push(` else {\n${body}\n}`);
        }
        return lines.join("");
    }
    generateFunctionDeclaration(decl) {
        // Store parameter names for named argument resolution
        this.functionParams.set(decl.name, decl.parameters.map((p) => p.name));
        const exportPrefix = decl.exported ? "export " : "";
        const params = decl.parameters.map((p) => p.name).join(", ");
        const frame = { js: false };
        this.bodyFrames.push(frame);
        // Generate body statements
        const bodyLines = decl.body.map((s) => {
            return "  " + this.generateStatement(s);
        });
        // Add return statement if there's a final return expression
        if (decl.returnExpression) {
            bodyLines.push("  " + this.marked(decl.returnExpression.line, "return " + this.generateExpression(decl.returnExpression) + ";"));
        }
        this.bodyFrames.pop();
        const body = bodyLines.join("\n");
        const isAsync = this.finishCallable(decl.name, body, frame);
        return `${exportPrefix}${isAsync ? "async " : ""}function ${decl.name}(${params}) {\n${body}\n}`;
    }
    generateFunctionCallCode(expr) {
        const paramNames = this.functionParams.get(expr.name);
        if (paramNames) {
            // Reorder arguments based on parameter names
            const argMap = new Map();
            const positionalArgs = [];
            for (const arg of expr.arguments) {
                if (arg.name) {
                    argMap.set(arg.name, this.generateExpression(arg.value));
                }
                else {
                    positionalArgs.push(this.generateExpression(arg.value));
                }
            }
            // Build final argument list in parameter order
            const finalArgs = [];
            for (let i = 0; i < paramNames.length; i++) {
                const paramName = paramNames[i];
                if (i < positionalArgs.length) {
                    finalArgs.push(positionalArgs[i]);
                }
                else if (argMap.has(paramName)) {
                    finalArgs.push(argMap.get(paramName));
                }
            }
            return `${expr.name}(${finalArgs.join(", ")})`;
        }
        else {
            // Unknown function (e.g., built-in), just pass args in order
            const args = expr.arguments.map((arg) => this.generateExpression(arg.value)).join(", ");
            return `${expr.name}(${args})`;
        }
    }
    generateExpression(expr) {
        switch (expr.type) {
            case "StringLiteral":
                return JSON.stringify(expr.value);
            case "NumberLiteral":
                return expr.value.toString();
            case "BoolLiteral":
                return expr.value.toString();
            case "NullLiteral":
                return "null";
            case "Identifier":
                return expr.name;
            case "BinaryExpression": {
                const left = this.generateExpression(expr.left);
                const right = this.generateExpression(expr.right);
                if (expr.arrayConcat) {
                    return `${this.wrapAwait(left)}.concat(${right})`;
                }
                if (expr.enumEq) {
                    this.helpers.add("eq");
                    return `${expr.operator === "!=" ? "!" : ""}__zz.eq(${left}, ${right})`;
                }
                return `(${left} ${expr.operator} ${right})`;
            }
            case "UnaryExpression": {
                const operand = this.generateExpression(expr.operand);
                return `(${expr.operator}${operand})`;
            }
            case "InterpolatedString": {
                // Generate JS template literal
                let result = "`";
                for (const part of expr.parts) {
                    if (part.kind === "text") {
                        // Escape backticks and ${} in text
                        result += part.value.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$/g, "\\$");
                    }
                    else {
                        result += "${" + this.generateExpression(part.value) + "}";
                    }
                }
                result += "`";
                return result;
            }
            case "CastExpression": {
                const inner = this.generateExpression(expr.expression);
                // Tuple cast: tiN(value) or tiN([1,2,3])
                if (isTupleType(expr.targetType)) {
                    // Convert to frozen array: single value becomes [value], array becomes copy
                    return `Object.freeze(Array.isArray(${inner}) ? [...${inner}] : [${inner}])`;
                }
                // Array cast from tuple: i[]((1,2,3))
                if (isArrayType(expr.targetType)) {
                    // Spread the tuple/array into a new mutable array
                    return `[...${inner}]`;
                }
                // Primitive casts
                switch (expr.targetType) {
                    case "string":
                        return `String(${inner})`;
                    case "int":
                        return `Math.trunc(Number(${inner}))`;
                    case "float":
                        return `Number(${inner})`;
                    case "bool":
                        return `Boolean(${inner})`;
                }
                return inner; // fallback
            }
            case "FunctionCall": {
                if (expr.selfWith) {
                    // with(field = value) inside a struct method: copy of `this`
                    this.helpers.add("with");
                    return `__zz.with(this, { ${this.objectFields(expr.arguments.map((a) => ({ name: a.name, value: a.value })))} })`;
                }
                const selfStruct = expr.selfMethod;
                if (selfStruct) {
                    // Sibling method called without a receiver inside a struct method: this.method(...)
                    const call = `this.${expr.name}(${expr.arguments.map((a) => this.generateExpression(a.value)).join(", ")})`;
                    return this.isSyncCallable(`${selfStruct}.${expr.name}`) ? call : `await ${call}`;
                }
                const code = this.generateFunctionCallCode(expr);
                // Calls through function values always await: the callee may be async
                if (!expr.viaValue && this.isSyncCallable(expr.name))
                    return code;
                return "await " + code;
            }
            case "ArrayLiteral": {
                const elements = expr.elements.map((e) => this.generateExpression(e)).join(", ");
                return `[${elements}]`;
            }
            case "TupleLiteral": {
                const elements = expr.elements.map((e) => this.generateExpression(e)).join(", ");
                return `Object.freeze([${elements}])`;
            }
            case "RangeExpression": {
                // Generate a range array: 5..8 => Array.from({length: 8-5+1}, (_, i) => 5 + i)
                const start = this.generateExpression(expr.start);
                const end = this.generateExpression(expr.end);
                return `Array.from({length: (${end}) - (${start}) + 1}, (_, i) => (${start}) + i)`;
            }
            case "IndexAccess": {
                const array = this.wrapAwait(this.generateExpression(expr.array));
                const index = this.generateExpression(expr.index);
                return `${array}[${index}]`;
            }
            case "MethodCall": {
                const object = this.wrapAwait(this.generateExpression(expr.object));
                const args = expr.arguments.map((a) => this.generateExpression(a)).join(", ");
                // Typechecker-resolved dispatch (preferred over the name heuristics below)
                const dispatch = expr.dispatch;
                if (dispatch) {
                    return this.generateDispatchedMethodCall(expr, dispatch, object, args);
                }
                const builtinMethods = ["len", "push", "pop", "at", "has", "get", "set"];
                // Heuristic: If object is a MemberExpression (like this.field), prefer built-ins
                // Also treat Identifiers that are field names as member expressions
                const isObjectMemberExpr = expr.object.type === "MemberExpression";
                const isObjectFieldName = expr.object.type === "Identifier" && this.currentStructFields.has(expr.object.name);
                if ((isObjectMemberExpr || isObjectFieldName) && builtinMethods.includes(expr.method)) {
                    // Member expressions (this.field, obj.prop) use built-ins for array/string/tuple methods
                    switch (expr.method) {
                        case "len":
                            return `${object}.length`;
                        case "push":
                            return `await ${object}.push(${args})`;
                        case "pop":
                            return `await ${object}.pop()`;
                        case "at":
                            return `await ${object}.charAt(${args})`;
                        case "has":
                            return `(${args} in ${object})`;
                        case "get":
                            return `${object}[${args}]`;
                        case "set": {
                            const setArgs = expr.arguments.map((a) => this.generateExpression(a));
                            return `(${object}[${setArgs[0]}] = ${setArgs[1]})`;
                        }
                    }
                }
                // For known struct instance variables, prefer struct methods over built-ins
                const isStructInstance = expr.object.type === "Identifier" && this.structInstanceVars.has(expr.object.name);
                if (isStructInstance) {
                    for (const [, methods] of this.structMethods) {
                        if (methods.has(expr.method)) {
                            if (args) {
                                return `await ${object}.${expr.method}(${args})`;
                            }
                            else {
                                return `await ${object}.${expr.method}()`;
                            }
                        }
                    }
                }
                // Built-in methods for non-struct variables
                if (builtinMethods.includes(expr.method)) {
                    switch (expr.method) {
                        case "len":
                            return `${object}.length`;
                        case "push":
                            return `await ${object}.push(${args})`;
                        case "pop":
                            return `await ${object}.pop()`;
                        case "at":
                            return `await ${object}.charAt(${args})`;
                        case "has":
                            return `(${args} in ${object})`;
                        case "get":
                            return `${object}[${args}]`;
                        case "set": {
                            const setArgs = expr.arguments.map((a) => this.generateExpression(a));
                            return `(${object}[${setArgs[0]}] = ${setArgs[1]})`;
                        }
                    }
                }
                // Check if this is a struct method
                for (const [, methods] of this.structMethods) {
                    if (methods.has(expr.method)) {
                        // Struct method: object.method(args)
                        if (args) {
                            return `await ${object}.${expr.method}(${args})`;
                        }
                        else {
                            return `await ${object}.${expr.method}()`;
                        }
                    }
                }
                // UFCS: non-builtin methods become function calls
                // str.upper() → upper(str)
                // str.split(",") → split(str, ",")
                if (args) {
                    return `await ${expr.method}(${object}, ${args})`;
                }
                else {
                    return `await ${expr.method}(${object})`;
                }
            }
            case "MemberExpression": {
                const object = this.wrapAwait(this.generateExpression(expr.object));
                return `${object}.${expr.property}`;
            }
            case "EnumAccess": {
                if (expr.arguments) {
                    const args = expr.arguments.map((a) => this.generateExpression(a)).join(", ");
                    return `${expr.enumName}.${expr.variant}(${args})`;
                }
                return `${expr.enumName}.${expr.variant}`;
            }
            case "StructInstantiation": {
                const fieldNames = this.structFields.get(expr.structName);
                if (fieldNames) {
                    // Reorder arguments based on field names
                    const argMap = new Map();
                    const positionalArgs = [];
                    for (const arg of expr.arguments) {
                        if (arg.name) {
                            argMap.set(arg.name, this.generateExpression(arg.value));
                        }
                        else {
                            positionalArgs.push(this.generateExpression(arg.value));
                        }
                    }
                    // Build final argument list in field order
                    const finalArgs = [];
                    for (let i = 0; i < fieldNames.length; i++) {
                        const fieldName = fieldNames[i];
                        if (i < positionalArgs.length) {
                            finalArgs.push(positionalArgs[i]);
                        }
                        else if (argMap.has(fieldName)) {
                            finalArgs.push(argMap.get(fieldName));
                        }
                    }
                    return `new ${expr.structName}(${finalArgs.join(", ")})`;
                }
                else {
                    // Unknown struct, just pass args in order
                    const args = expr.arguments.map((arg) => this.generateExpression(arg.value)).join(", ");
                    return `new ${expr.structName}(${args})`;
                }
            }
            case "JLiteral": {
                const mapType = expr.mapType;
                if (mapType) {
                    const intKeys = mapType.keyType === "int";
                    const entries = expr.fields
                        .map((f) => `[${intKeys ? f.key : JSON.stringify(f.key)}, ${this.generateExpression(f.value)}]`)
                        .join(", ");
                    return entries ? `new Map([${entries}])` : `new Map()`;
                }
                const fields = expr.fields
                    .map((f) => `${this.objectKey(f.key)}: ${this.generateExpression(f.value)}`)
                    .join(", ");
                return `{${fields}}`;
            }
            case "MatchExpression":
                return this.generateMatchExpression(expr);
            case "SpawnExpression": {
                this.hasSpawn = true;
                if (expr.call.type === "FunctionCall") {
                    const call = this.generateFunctionCallCode(expr.call);
                    // A plain (sync) function returns a value, not a promise: wrap it
                    return this.isSyncCallable(expr.call.name) ? `new Spawn((async () => ${call})())` : `new Spawn(${call})`;
                }
                else {
                    // MethodCall — generate without await (wrapped: the method may be sync)
                    return `new Spawn((async () => ${this.generateMethodCallCodeWithoutAwait(expr.call)})())`;
                }
            }
            case "CompTimeExpression": {
                // The evaluator should have set evaluatedValue
                if (expr.evaluatedValue) {
                    return this.serializeCompTimeValue(expr.evaluatedValue);
                }
                // Fallback: if not evaluated, emit null (shouldn't happen if evaluator ran)
                return "null";
            }
        }
    }
    // Method call whose receiver type the typechecker resolved
    generateDispatchedMethodCall(expr, dispatch, object, args) {
        const argList = expr.arguments.map((a) => this.generateExpression(a));
        switch (dispatch) {
            case "len":
                return `${object}.length`;
            case "push":
                return `${object}.push(${args})`;
            case "pop":
                return `${object}.pop()`;
            case "at":
                return `${object}.charAt(${args})`;
            case "map-get":
                return `${object}.get(${args})`;
            case "map-has":
                return `${object}.has(${args})`;
            case "map-set":
                return `${object}.set(${args})`;
            case "map-del":
                return `${object}.delete(${args})`;
            case "map-len":
                return `${object}.size`;
            case "map-keys":
                return `[...${object}.keys()]`;
            case "map-values":
                return `[...${object}.values()]`;
            case "arr-with":
                this.helpers.add("arrWith");
                return `__zz.arrWith(${object}, ${argList[0]}, ${argList[1]})`;
            case "arr-without":
                this.helpers.add("arrWithout");
                return `__zz.arrWithout(${object}, ${argList[0]})`;
            case "map-with":
                return `new Map(${object}).set(${argList[0]}, ${argList[1]})`;
            case "map-without":
                this.helpers.add("mapWithout");
                return `__zz.mapWithout(${object}, ${argList[0]})`;
            case "j-has":
                return `(${args} in ${object})`;
            case "j-get":
                return `${object}[${args}]`;
            case "j-set":
                return `(${object}[${argList[0]}] = ${argList[1]})`;
            case "j-len":
                return `Object.keys(${object}).length`;
            case "struct-with": {
                this.helpers.add("with");
                return `__zz.with(${object}, { ${this.objectFields(expr.namedArguments ?? [])} })`;
            }
            case "method": {
                const structName = expr.dispatchStruct;
                const call = `${object}.${expr.method}(${args})`;
                return structName && this.isSyncCallable(`${structName}.${expr.method}`) ? call : `await ${call}`;
            }
            case "field":
                return `await ${object}.${expr.method}(${args})`;
            case "ufcs":
            default: {
                const call = args ? `${expr.method}(${object}, ${args})` : `${expr.method}(${object})`;
                return this.isSyncCallable(expr.method) ? call : `await ${call}`;
            }
        }
    }
    // Runtime helper definitions, emitted only when used
    generateHelpers() {
        const defs = {
            // Structural equality for enum values that carry payloads (tagged objects)
            eq: `eq(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || a.$tag === undefined || a.$tag !== b.$tag) return false;
    for (const k in a) if (!__zz.eq(a[k], b[k])) return false;
    return true;
  }`,
            // Copy of a struct instance with some fields replaced (keeps its class)
            with: `with(o, changes) {
    return Object.assign(Object.create(Object.getPrototypeOf(o)), o, changes);
  }`,
            // Array copies with one element replaced / removed. Unlike JS's with() and toSpliced(),
            // an index outside 0..len-1 is an error in both (no counting from the end)
            arrWith: `arrWith(a, i, v) {
    if (!(i >= 0 && i < a.length)) throw new RangeError(\`with(\${i}, ...): index out of range for an array of length \${a.length}\`);
    return a.with(i, v);
  }`,
            arrWithout: `arrWithout(a, i) {
    if (!(i >= 0 && i < a.length)) throw new RangeError(\`without(\${i}): index out of range for an array of length \${a.length}\`);
    return a.toSpliced(i, 1);
  }`,
            // Map copy without a key (a missing key is fine: like del, nothing to remove)
            mapWithout: `mapWithout(m, k) {
    const copy = new Map(m);
    copy.delete(k);
    return copy;
  }`,
        };
        const body = [...this.helpers].map((h) => "  " + defs[h]).join(",\n");
        return `const __zz = {\n${body}\n};`;
    }
    // `await f().x` parses as `await (f().x)` in JS; the ZZ meaning is `(await f()).x`
    wrapAwait(code) {
        return code.startsWith("await ") ? `(${code})` : code;
    }
    serializeCompTimeValue(value) {
        switch (value.kind) {
            case "int":
            case "float":
                return value.value.toString();
            case "string":
                return JSON.stringify(value.value);
            case "bool":
                return value.value.toString();
            case "null":
                return "null";
            case "array":
                return `[${value.values.map((v) => this.serializeCompTimeValue(v)).join(", ")}]`;
            case "tuple":
                return `Object.freeze([${value.values.map((v) => this.serializeCompTimeValue(v)).join(", ")}])`;
            case "j": {
                const fields = value.fields
                    .map((f) => `${JSON.stringify(f.key)}: ${this.serializeCompTimeValue(f.value)}`)
                    .join(", ");
                return `{${fields}}`;
            }
        }
    }
    generateMethodCallCodeWithoutAwait(expr) {
        const object = this.wrapAwait(this.generateExpression(expr.object));
        const args = expr.arguments.map((a) => this.generateExpression(a)).join(", ");
        const builtinMethods = ["len", "push", "pop", "at", "has", "get", "set"];
        // Heuristic: If object is a MemberExpression (like this.field), prefer built-ins
        // Also treat Identifiers that are field names as member expressions
        // If object is just an Identifier (and not a field), check struct methods first
        const isObjectMemberExpr = expr.object.type === "MemberExpression";
        const isObjectFieldName = expr.object.type === "Identifier" && this.currentStructFields.has(expr.object.name);
        if ((isObjectMemberExpr || isObjectFieldName) && builtinMethods.includes(expr.method)) {
            // Member expressions (this.field, obj.prop) use built-ins for array/string/tuple methods
            switch (expr.method) {
                case "len":
                    return `${object}.length`;
                case "push":
                    return `${object}.push(${args})`;
                case "pop":
                    return `${object}.pop()`;
                case "at":
                    return `${object}.charAt(${args})`;
                case "has":
                    return `(${args} in ${object})`;
                case "get":
                    return `${object}[${args}]`;
                case "set": {
                    const setArgs = expr.arguments.map((a) => this.generateExpression(a));
                    return `(${object}[${setArgs[0]}] = ${setArgs[1]})`;
                }
            }
        }
        // Check if this is a struct method (for Identifier objects that are not fields)
        if (!isObjectMemberExpr && !isObjectFieldName) {
            for (const [, methods] of this.structMethods) {
                if (methods.has(expr.method)) {
                    // Struct method: object.method(args)
                    if (args) {
                        return `${object}.${expr.method}(${args})`;
                    }
                    else {
                        return `${object}.${expr.method}()`;
                    }
                }
            }
        }
        // Built-in methods for remaining cases
        if (builtinMethods.includes(expr.method)) {
            switch (expr.method) {
                case "len":
                    return `${object}.length`;
                case "push":
                    return `${object}.push(${args})`;
                case "pop":
                    return `${object}.pop()`;
                case "at":
                    return `${object}.charAt(${args})`;
                case "has":
                    return `(${args} in ${object})`;
                case "get":
                    return `${object}[${args}]`;
                case "set": {
                    const setArgs = expr.arguments.map((a) => this.generateExpression(a));
                    return `(${object}[${setArgs[0]}] = ${setArgs[1]})`;
                }
            }
        }
        // UFCS: non-builtin methods become function calls
        // str.upper() → upper(str)
        // str.split(",") → split(str, ",")
        if (args) {
            return `${expr.method}(${object}, ${args})`;
        }
        else {
            return `${expr.method}(${object})`;
        }
    }
    generateMatchExpression(match) {
        const value = this.generateExpression(match.value);
        const tempVar = `__match_${match.line}`;
        const lines = [];
        lines.push(`  const ${tempVar} = ${value};`);
        let first = true;
        for (const arm of match.arms) {
            const cond = this.generatePatternCondition(arm.pattern, tempVar, arm.guard);
            const keyword = first ? "if" : " else if";
            first = false;
            lines.push(`  ${keyword} (${cond}) {`);
            // Generate bindings
            for (const binding of this.generatePatternBindings(arm.pattern, tempVar)) {
                lines.push(`    ${binding}`);
            }
            // Generate body statements
            for (const stmt of arm.body) {
                lines.push(`    ${this.generateStatement(stmt)}`);
            }
            // Generate result expression if present
            if (arm.resultExpression) {
                lines.push(`    ${this.marked(arm.resultExpression.line, `return ${this.generateExpression(arm.resultExpression)};`)}`);
            }
            lines.push(`  }`);
        }
        // Arrow IIFE (keeps `this` inside struct methods); async only when an arm awaits
        const inner = lines.join("\n");
        if (/\bawait\b/.test(inner)) {
            return `(await (async () => {\n${inner}\n})())`;
        }
        return `(() => {\n${inner}\n})()`;
    }
    generatePatternCondition(pattern, tempVar, guard) {
        let cond = this.patternTest(pattern, tempVar);
        if (guard) {
            // Generate guard code and replace binding names with accessor expressions
            let guardCode = this.generateExpression(guard);
            guardCode = this.substituteBindingsInGuard(guardCode, pattern, tempVar);
            cond = `(${cond}) && (${guardCode})`;
        }
        return cond;
    }
    // JS condition testing whether the value at `v` matches `pattern` (bindings always match)
    patternTest(pattern, v) {
        const join = (conds) => {
            const real = conds.filter((c) => c !== "true");
            return real.length > 0 ? real.join(" && ") : "true";
        };
        const fieldTests = (fields, access) => fields.map((f, i) => (f.pattern ? this.patternTest(f.pattern, access(i)) : "true"));
        switch (pattern.kind) {
            case "wildcard":
            case "binding":
                return "true";
            case "enum": {
                if (!pattern.fields && !pattern.hasPayload) {
                    return `${v} === ${pattern.enumName}.${pattern.variant}`;
                }
                const tagTest = `(${v} !== null && typeof ${v} === "object" && ${v}.$tag === "${pattern.variant}")`;
                return join([tagTest, ...fieldTests(pattern.fields ?? [], (i) => `${v}.$${i}`)]);
            }
            case "literal":
                return `${v} === ${this.generateExpression(pattern.value)}`;
            case "struct": {
                const fieldNames = this.structFields.get(pattern.structName);
                if (!fieldNames)
                    return "true";
                return join(fieldTests(pattern.fields, (i) => `${v}.${fieldNames[i]}`));
            }
            case "tuple":
                return join(fieldTests(pattern.elements, (i) => `${v}[${i}]`));
            case "j": {
                const jConds = [];
                for (const field of pattern.fields) {
                    jConds.push(`"${field.key}" in ${v}`);
                    if (field.pattern)
                        jConds.push(this.patternTest(field.pattern, `${v}.${field.key}`));
                }
                return join(jConds);
            }
        }
    }
    // Names bound by a pattern and the JS expression each one reads from
    patternBindingPaths(pattern, v) {
        const out = [];
        const fromFields = (fields, access) => {
            fields.forEach((f, i) => {
                if (f.binding)
                    out.push({ name: f.binding, path: access(i) });
                if (f.pattern)
                    out.push(...this.patternBindingPaths(f.pattern, access(i)));
            });
        };
        switch (pattern.kind) {
            case "binding":
                out.push({ name: pattern.name, path: v });
                break;
            case "enum":
                fromFields(pattern.fields ?? [], (i) => `${v}.$${i}`);
                break;
            case "struct": {
                const fieldNames = this.structFields.get(pattern.structName);
                if (fieldNames)
                    fromFields(pattern.fields, (i) => `${v}.${fieldNames[i]}`);
                break;
            }
            case "tuple":
                fromFields(pattern.elements, (i) => `${v}[${i}]`);
                break;
            case "j":
                for (const field of pattern.fields) {
                    if (field.binding)
                        out.push({ name: field.binding, path: `${v}.${field.key}` });
                    if (field.pattern)
                        out.push(...this.patternBindingPaths(field.pattern, `${v}.${field.key}`));
                }
                break;
        }
        return out;
    }
    substituteBindingsInGuard(guardCode, pattern, tempVar) {
        let result = guardCode;
        for (const { name, path } of this.patternBindingPaths(pattern, tempVar)) {
            const regex = new RegExp(`(?<![a-zA-Z0-9_])${name}(?![a-zA-Z0-9_])`, "g");
            result = result.replace(regex, path);
        }
        return result;
    }
    generatePatternBindings(pattern, tempVar) {
        return this.patternBindingPaths(pattern, tempVar).map(({ name, path }) => `const ${name} = ${path};`);
    }
}
