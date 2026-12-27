"""Build C shards and a flat PE image from the player's local game archive."""
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import zipfile

import pefile

source, dependency, output = map(Path, sys.argv[1:])
sys.path.insert(0, str(dependency / 'tools'))
import lift

output.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(source) as archive:
    exe = archive.read('DotC.exe')
if hashlib.sha256(exe).hexdigest() != 'fdb0d6c2e6e9829ea4ab6a8701640259a8c069e1ea6ffa5cc83de218877a4402':
    raise SystemExit('Unsupported DotC.exe version')
path = output / 'DotC.exe'
path.write_bytes(exe)
pe = pefile.PE(data=exe)
base = pe.OPTIONAL_HEADER.ImageBase
entry = base + pe.OPTIONAL_HEADER.AddressOfEntryPoint
image = bytearray(pe.get_memory_mapped_image())
imports = []
for library in pe.DIRECTORY_ENTRY_IMPORT:
    for item in library.imports:
        struct.pack_into('<I', image, item.address-base, 0x10100000 + len(imports)*4)
        imports.append(item.name.decode('ascii'))
(output/'image.bin').write_bytes(image)
(output/'imports.inc').write_text(''.join(json.dumps(name)+',\n' for name in imports))

# The upstream lifter also knows about NFS split-screen relocations and
# nonlocal returns. Neither address list belongs to this executable.
os.environ['JTSWITCH'] = '1'
compiler = lift.Lifter(str(path), comments=False, trap=True, hooks={
    0x402a20, 0x46117c, 0x492935, 0x44e4dc, 0x4ae955, 0x4ae227, 0x4ae93d,
})
compiler.retpast.clear()
compiler.IB = None
pending = {entry}
def function_pointer(x):
    # Game functions are aligned; the statically linked D3DX and CRT code isn't.
    return compiler.in_text(x) and (x % 16 == 0 or x >= 0x4e0000)

for section in pe.sections[1:3]:
    data = section.get_data()
    words = [x for x, in struct.iter_unpack('<I', data[:len(data)//4*4])]
    for i, x in enumerate(words):
        if function_pointer(x) and (x % 16 == 0 or x >= 0x51bf26 or
                                    (i and compiler.in_text(words[i-1])) or
                                    (i+1 < len(words) and compiler.in_text(words[i+1]))):
            pending.add(x)

seen = set()
header = '''#include "cpu.h"
void unsupported_insn(CPU*,uint32_t,const char*);
void cpuid_shim(CPU*);
uint64_t rdtsc_shim(void);
'''
for path in output.glob('unit*.c'):
    path.unlink()
while pending:
    unit = output / f'unit{len(seen):05d}.c'
    bodies, declarations = [], set()
    for _ in range(80):
        if not pending:
            break
        address = pending.pop()
        seen.add(address)
        if address in (0x520b40, 0x527480):
            continue  # CRT copies use alignment-dependent jumps; see host.c.
        code, calls = compiler.lift(address)
        bodies.append(code)
        targets = {x for x in calls if compiler.in_text(x)}
        declarations.update(targets)
        # Vtables in .data are only part of the picture. Include callbacks
        # installed by constructors as immediate operands as well.
        for block in compiler.last_blocks.values():
            for ins in block:
                if ins.mnemonic not in ('mov','push'):
                    continue
                op = ins.operands[-1]
                if op.type == lift.X86_OP_IMM and function_pointer(op.imm):
                    targets.add(op.imm)
            # MSVC sometimes puts the switch bound in a register. The
            # upstream lifter leaves these as indirect tail calls.
            if block and block[-1].mnemonic == 'jmp' and block[-1].address not in compiler.jtab:
                op = block[-1].operands[0]
                if op.type == lift.X86_OP_MEM and op.mem.scale == 4 and not op.mem.base:
                    table = op.mem.disp
                    while compiler.in_text(table + 3):
                        target, = struct.unpack_from('<I', image, table-base)
                        if not compiler.in_text(target):
                            break
                        targets.add(target)
                        table += 4
        pending.update(targets - seen)
    unit.write_text(header + ''.join(f'void sub_{x:08x}(CPU*);\n' for x in sorted(declarations)) + '\n'.join(bodies))
    print(len(seen), 'translated,', len(pending), 'queued', flush=True)
with (output/'table.c').open('w') as f:
    f.write(header)
    for x in sorted(seen):
        f.write(f'void sub_{x:08x}(CPU*);\n')
    f.write('void install_functions(void) {\n')
    for x in sorted(seen):
        f.write(f'  g_dtab[0x{x:x}u - DISPATCH_TEXT_BASE] = sub_{x:08x};\n')
    f.write(f'}}\nvoid start_game(CPU* c) {{ sub_{entry:08x}(c); }}\n')
print('Imports:', len(imports), 'unsupported:', compiler.trap_kinds)
