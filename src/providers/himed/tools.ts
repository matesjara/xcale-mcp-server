import { z } from 'zod';

import { ProviderErrorCode } from '../../core/errors';
import {
  err,
  ok,
  type ToolDefinition,
  type ToolHandlerContext,
  toolFactory,
} from '../../core/tool';

import type { HimedClient } from './client';
import type { HimedContext } from './context';
import { envelopeRows, unwrapHimed, unwrapHimedScheduling } from './errors';

type Ctx = ToolHandlerContext<HimedContext>;

/** Autoagendamiento rows come back as JSON arrays of objects; guard the shape before projecting. */
function rows(data: unknown): ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
}

/**
 * The unified HiMed provider (ADR: himed-multi-credential-provider). One provider, four credential
 * groups — each tool declares its `credentialGroup` and the materializer injects that group's secret:
 *  - `demograficos` (api_key): patient writes on `m.medsas.co/.../Demograficos/*.php`.
 *  - `directorio` (api_key, the Sedes key): `list_locations` on `m.medsas.co`; it is the `connectionProbe`.
 *  - `doctores` (api_key, the Doctores key): `list_doctors` on `m.medsas.co`. HiMed issues one key per
 *    API, so the Sedes key does not work here and this group never falls back to it.
 *  - `autoagendamiento` (token + `codigo_servicio` context): the Autoagendamiento RPC endpoint.
 * Sandbox-verified (ship-log 2026-10-01): Demográficos dates are YYYY-MM-DD; scheduling dates DD-MM-YYYY
 * / times HH:mm:ss; availability keys the professional on `idEspecialista`; cancel needs `idPaciente`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
/** Keys update_patient's free-form `fields` may never carry (identity + the injected credential fields). */
const RESERVED_UPDATE_KEYS = new Set(['tipo_documento', 'id_paciente', 'api_key', 'token']);

/**
 * A HiMed slot (`DD-MM-YYYY` + `HH:mm:ss`, clinic-local) as an instant. HiMed is Colombia-only and
 * Colombia is UTC-5 with no daylight saving, so the offset is fixed. `null` when unparseable.
 */
function slotInstant(fecha: unknown, hora: unknown): Date | null {
  const d = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(fecha));
  const t = /^(\d{2}):(\d{2})/.exec(String(hora));
  if (!d || !t) return null;
  return new Date(`${d[3]}-${d[2]}-${d[1]}T${t[1]}:${t[2]}:00-05:00`);
}

/** The day after a `DD-MM-YYYY` date, in the same format (calendar arithmetic in UTC). `null` if unparseable. */
function nextDay(fecha: string): string | null {
  const d = /^(\d{2})-(\d{2})-(\d{4})$/.exec(fecha);
  if (!d) return null;
  const next = new Date(Date.UTC(Number(d[3]), Number(d[2]) - 1, Number(d[1]) + 1));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(next.getUTCDate())}-${pad(next.getUTCMonth() + 1)}-${next.getUTCFullYear()}`;
}

const WEEKDAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const MONTHS = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];

/**
 * consultarDisponibilidad rows as slots `{ disponibilidad, fecha, hora, duracion }`.
 *
 * We ask HiMed for `forma: 'json'`: one row per working day, `fecha` YYYY-MM-DD and the free hours in
 * `horas`. Its `texto` form is wrong — live 2026-11-18, a clinic's production: for a 30-day range it
 * gave every day one slot at the jornada's END (18:00, a time nobody can book) and repeated it, while
 * `json` for the same professional and dates listed 13:00, 14:00, 15:00, 17:00. A row already in the
 * slot shape (`hora` present) is passed through, so an older answer still reads.
 */
function availabilitySlots(data: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows(data)) {
    if (!Array.isArray(r.horas)) {
      out.push({
        disponibilidad: r.disponibilidad,
        fecha: r.fecha,
        hora: r.hora,
        duracion: r.duracion ?? r.duraccion,
      });
      continue;
    }
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r.fecha));
    for (const h of r.horas) {
      const hora = String(h);
      const t = /^(\d{2}):(\d{2})/.exec(hora);
      if (!iso || !t) {
        out.push({
          disponibilidad: `${String(r.fecha)} ${hora}`,
          fecha: r.fecha,
          hora,
          duracion: r.tiempoIntervalos,
        });
        continue;
      }
      const day = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
      const hh = Number(t[1]);
      const h12 = String(((hh + 11) % 12) + 1).padStart(2, '0');
      out.push({
        disponibilidad: `${WEEKDAYS[day.getUTCDay()]}, ${iso[3]} de ${MONTHS[day.getUTCMonth()]} - ${h12}:${t[2]} ${hh < 12 ? 'AM' : 'PM'}`,
        fecha: `${iso[3]}-${iso[2]}-${iso[1]}`,
        hora,
        duracion: r.tiempoIntervalos,
      });
    }
  }
  return out;
}

export function buildHimedTools(
  client: HimedClient,
  now: () => Date = () => new Date(),
): ReadonlyArray<ToolDefinition<any, HimedContext>> {
  const tool = toolFactory<HimedContext>();

  /**
   * The patient a call acts on, named by their document number (ADR 0019). Every tool that reads or
   * changes ONE EXISTING patient's records or appointments declares it, so a consumer can refuse a
   * call for a patient who is not the person writing. Binding a document number to that person is the
   * consumer's job — this server only says which field names the patient.
   *
   * `alwaysEnforce: true` because this is health data (Ley 1581): its protection is not the clinic's
   * to opt out of, so the consumer gates it regardless of the tenant's identity mode. (The CREATE
   * tools — book/register — carry no policy at all and stay open; creating is not reading someone's
   * records.)
   */
  const actsOnPatient = (...identityFields: string[]) =>
    ({ mode: 'subject-bound', identityFields, alwaysEnforce: true }) as const;

  /** Autoagendamiento dispatch: adds `accion` + `codigo_servicio` (context); the materializer injects `token`. */
  const call = (ctx: Ctx, accion: string, fields: Record<string, unknown>) =>
    client.callScheduling(ctx.request, {
      accion,
      ...fields,
      codigo_servicio: ctx.metadata.codigo_servicio,
    });

  // ─── Demográficos (group: demograficos) ──────────────────────────────────
  const createPatient = tool({
    name: 'mcp_himed_create_patient',
    description:
      'Create a patient in HiMed (idempotent: also confirms an existing patient). Required by the ' +
      'scheduling flow, which can only book patients that already exist. Pass the contact details the ' +
      "patient gave (celular, email) so they reach the clinic's record; an already existing patient is " +
      'confirmed, not updated.',
    credentialGroup: 'demograficos',
    // Intentionally NO identityPolicy: registering a NEW patient cannot require the patient to be
    // verified first (there is no record to bind to yet), so gating it would lock a new patient out
    // of the clinic entirely. Creating a record is not reading or changing someone else's — the
    // identity gate protects the reads and the cancel/modify, where the leak actually is.
    input: z
      .object({
        tipoDocumento: z
          .string()
          .min(1)
          .describe('Document type code (see HiMed reference catalog)'),
        idPaciente: z.string().min(4).max(20).describe('Patient document number'),
        primerNombre: z.string().min(1),
        segundoNombre: z.string().min(1).optional(),
        primerApellido: z.string().min(1),
        segundoApellido: z.string().min(1).optional(),
        fechaNacimiento: z
          .string()
          .min(1)
          .describe('Birth date, YYYY-MM-DD (confirmed against the sandbox 2026-10-01)'),
        // Optional contact fields of HiMed's patient record (keys observed in `datos_paciente`,
        // production 2026-12-22). Which of them an agent asks for is the clinic's instructions; this
        // tool only carries what it is given, so the clinic's record is not created without them.
        celular: z
          .string()
          .min(7)
          .max(15)
          .optional()
          .describe("Patient's mobile number, digits only, without the country code"),
        indicativoCelular: z
          .string()
          .min(1)
          .max(4)
          .optional()
          .describe('Country calling code of the mobile, digits only (57 = Colombia)'),
        email: z.string().email().optional(),
      })
      .strict(),
    handler: async (args, ctx) => {
      // Only the keys the agent gave: an absent optional field is omitted, never sent empty.
      const optional = Object.fromEntries(
        Object.entries({
          segundo_nombre: args.segundoNombre,
          segundo_apellido: args.segundoApellido,
          celular: args.celular,
          indicativo_celular: args.indicativoCelular,
          email: args.email,
        }).filter(([, v]) => v !== undefined),
      );
      const res = await client.post('Demograficos/crearPaciente.php', ctx.request, {
        tipo_documento: args.tipoDocumento,
        id_paciente: args.idPaciente,
        primer_nombre: args.primerNombre,
        primer_apellido: args.primerApellido,
        fecha_nacimiento: args.fechaNacimiento,
        ...optional,
      });
      const out = unwrapHimed(res, 'create_patient', { existsIsSuccess: true });
      return out.ok ? ok(out.data) : err(out.code, out.message);
    },
  });

  const updatePatient = tool({
    name: 'mcp_himed_update_patient',
    description:
      "Update a patient's modifiable demographic fields. tipoDocumento + idPaciente identify the " +
      'patient and cannot be changed here (use change_patient_document for that).',
    credentialGroup: 'demograficos',
    identityPolicy: actsOnPatient('idPaciente'),
    input: z
      .object({
        tipoDocumento: z.string().min(1),
        idPaciente: z.string().min(4).max(20),
        fields: z
          .record(z.string(), z.union([z.string(), z.number()]))
          // Identity and credential keys inside `fields` would retarget the write at ANOTHER patient
          // (or overwrite the injected secret), bypassing change_patient_document's audit reason.
          .refine((f) => !Object.keys(f).some((k) => RESERVED_UPDATE_KEYS.has(k.toLowerCase())), {
            message:
              'fields cannot carry tipo_documento, id_paciente, api_key or token — use change_patient_document to change a document',
          })
          .describe('Modifiable demographic fields to update (allow-listed at the consumer)'),
      })
      .strict(),
    handler: async (args, ctx) => {
      // Identity last, so even a key the refine missed can never override which patient is written.
      const res = await client.post('Demograficos/modificarPaciente.php', ctx.request, {
        ...args.fields,
        tipo_documento: args.tipoDocumento,
        id_paciente: args.idPaciente,
      });
      const out = unwrapHimed(res, 'update_patient');
      return out.ok ? ok(out.data) : err(out.code, out.message);
    },
  });

  const changePatientDocument = tool({
    name: 'mcp_himed_change_patient_document',
    description: "Change a patient's document type and/or number, with an audit reason.",
    credentialGroup: 'demograficos',
    identityPolicy: actsOnPatient('idPacienteActual', 'idPacienteNuevo'),
    input: z
      .object({
        tipoIdActual: z.string().min(1),
        idPacienteActual: z.string().min(1),
        tipoIdNuevo: z.string().min(1),
        idPacienteNuevo: z.string().min(1),
        motivoCambio: z.string().min(1),
      })
      .strict(),
    handler: async (args, ctx) => {
      const res = await client.post('Demograficos/modificarIdTipoIdPaciente.php', ctx.request, {
        tipo_id_actual: args.tipoIdActual,
        id_paciente_actual: args.idPacienteActual,
        tipo_id_nuevo: args.tipoIdNuevo,
        id_paciente_nuevo: args.idPacienteNuevo,
        motivo_cambio: args.motivoCambio,
      });
      const out = unwrapHimed(res, 'change_patient_document');
      return out.ok ? ok(out.data) : err(out.code, out.message);
    },
  });

  // ─── Sedes (group: directorio) and Doctores (group: doctores) ────────────────────────────────
  const listLocations = tool({
    name: 'mcp_himed_list_locations',
    description:
      'List active clinic sedes (full directory) with address, optionally filtered by area.',
    credentialGroup: 'directorio',
    input: z
      .object({
        pais: z.string().optional(),
        departamento: z.string().optional(),
        ciudad: z.string().optional(),
      })
      .strict(),
    handler: async (args, ctx) => {
      const res = await client.post('Sedes/consultarSedes.php', ctx.request, {
        ...(args.pais !== undefined ? { pais: args.pais } : {}),
        ...(args.departamento !== undefined ? { departamento: args.departamento } : {}),
        ...(args.ciudad !== undefined ? { ciudad: args.ciudad } : {}),
      });
      const out = unwrapHimed(res, 'list_locations');
      if (!out.ok) return err(out.code, out.message);
      return ok(
        envelopeRows(out.data, 'info_sede').map((r) => ({
          idSede: r.id_sede,
          sede: r.sede,
          direccion: r.direccion,
          telefono: r.telefono,
          municipio: r.municipio,
        })),
      );
    },
  });

  const listDoctors = tool({
    name: 'mcp_himed_list_doctors',
    description:
      'List active health professionals (full directory), optionally filtered by specialty or user. ' +
      'Richer than the scheduling list; use for professional info beyond booking.',
    credentialGroup: 'doctores',
    input: z
      .object({
        tipoUser: z.string().optional().describe('User type filter (e.g. "2" = professional)'),
        idEspecialidad: z.string().optional(),
        idUsuario: z.string().optional(),
      })
      .strict(),
    handler: async (args, ctx) => {
      const res = await client.post('Usuarios/consultarUsuarios.php', ctx.request, {
        ...(args.tipoUser !== undefined ? { tipo_user: args.tipoUser } : {}),
        ...(args.idEspecialidad !== undefined ? { id_especialidad: args.idEspecialidad } : {}),
        ...(args.idUsuario !== undefined ? { id_usuario: args.idUsuario } : {}),
      });
      const out = unwrapHimed(res, 'list_doctors');
      if (!out.ok) return err(out.code, out.message);
      // Curate: drop the professional's contact PHI (email, phones, address, birth date).
      return ok(
        envelopeRows(out.data, 'usuarios').map((r) => ({
          idUsuario: r.id_usuario,
          nombres: r.nombres,
          apellidos: r.apellidos,
          rol: r.rol,
          idEspecialidad: r.id_especialidad,
        })),
      );
    },
  });

  // ─── Autoagendamiento (group: autoagendamiento) ──────────────────────────
  // ─── Per-group credential probes (control-plane: never on the agent's menu) ───────────────────
  // The consumer runs every group's probe at connect (auth.ts `groups[].probe`), so no token is stored
  // unverified. Each directory group's probe is its own read: `list_locations` (Sedes), `list_doctors` (Doctores).

  const verifyDemograficos = tool({
    name: 'mcp_himed_verify_demograficos',
    description:
      'Control-plane: prove the Demográficos token. Writes nothing — sends a create with an EMPTY body; ' +
      'HiMed answers 401 to a bad token and 400 (invalid data, nothing created) to a good one.',
    credentialGroup: 'demograficos',
    controlPlane: true,
    input: z.object({}).strict(),
    handler: async (_args, ctx) => {
      const res = await client.post('Demograficos/crearPaciente.php', ctx.request, {});
      if (res.ok) return ok({ verified: true });
      if (res.errorCode === ProviderErrorCode.AUTH_EXPIRED) {
        return err(ProviderErrorCode.AUTH_EXPIRED, 'HiMed rejected the Demográficos token');
      }
      // HiMed down / unreachable: we cannot vouch for the token — fail closed.
      if (res.errorCode === ProviderErrorCode.PROVIDER_UNAVAILABLE) {
        return err(res.errorCode, `HiMed verify_demograficos failed (HTTP ${res.status})`);
      }
      // Only the expected 400 ("Los datos no son validos") proves the token: it comes AFTER the token
      // check passed. Anything else (404, 429, an unexpected shape) vouches for nothing — fail closed.
      if (res.status === 400) return ok({ verified: true });
      return err(
        ProviderErrorCode.PROVIDER_ERROR,
        `HiMed verify_demograficos got an unexpected answer (HTTP ${res.status}) — token not verified`,
      );
    },
  });

  const verifyAutoagendamiento = tool({
    name: 'mcp_himed_verify_autoagendamiento',
    description:
      'Control-plane: prove the Autoagendamiento token and service code with a read (patient-exists on ' +
      'a document no clinic issues). A bad token is AUTH_EXPIRED.',
    credentialGroup: 'autoagendamiento',
    controlPlane: true,
    input: z.object({}).strict(),
    handler: async (_args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'existePaciente', { idPaciente: '0000000000' }),
        'verify_autoagendamiento',
      );
      return out.ok ? ok({ verified: true }) : err(out.code, out.message);
    },
  });

  const patientExists = tool({
    name: 'mcp_himed_patient_exists',
    description:
      'Check whether a patient already exists in the clinic (required before booking). Returns the ' +
      "patient's name so the agent can confirm identity.",
    credentialGroup: 'autoagendamiento',
    identityPolicy: actsOnPatient('idPaciente'),
    input: z.object({ idPaciente: z.string().min(4).max(20) }).strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(await call(ctx, 'existePaciente', args), 'patient_exists');
      if (!out.ok) return err(out.code, out.message);
      const first = rows(out.data)[0];
      const found = !!first && Number(first.cantidad ?? 0) > 0;
      return ok(
        found
          ? { found: true, nombre: first.nombre, idEntidad: first.idEntidad }
          : { found: false },
      );
    },
  });

  const listSpecialties = tool({
    name: 'mcp_himed_list_specialties',
    description: 'List medical specialties available at a sede.',
    credentialGroup: 'autoagendamiento',
    input: z.object({ idSede: z.union([z.string(), z.number()]) }).strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'listarEspecialidades', args),
        'list_specialties',
      );
      if (!out.ok) return err(out.code, out.message);
      return ok(
        rows(out.data).map((r) => ({
          idEspecialidad: r.idEspecialidad,
          descripcion: r.descripcion,
        })),
      );
    },
  });

  const listProfessionals = tool({
    name: 'mcp_himed_list_professionals',
    description:
      'List health professionals at a sede for a specialty. idUsuario is the booking id.',
    credentialGroup: 'autoagendamiento',
    input: z
      .object({
        idSede: z.union([z.string(), z.number()]),
        // list_specialties hands the agent a number; accept either and send a number — HiMed's
        // listarUsuarios fails on a string one ("not enough arguments for format string", live
        // 2026-11-18) and returns the professionals for the same id as a number.
        idEspecialidad: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]),
      })
      .strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'listarUsuarios', {
          idSede: args.idSede,
          idEspecialidad: Number(args.idEspecialidad),
        }),
        'list_professionals',
      );
      if (!out.ok) return err(out.code, out.message);
      return ok(
        rows(out.data).map((r) => ({
          idUsuario: r.idUsuario,
          usuario: r.usuario,
          especialidad: r.especialidad,
        })),
      );
    },
  });

  const listModalities = tool({
    name: 'mcp_himed_list_modalities',
    description:
      'List attention modalities (in-person, telemedicine, home) for a professional/sede.',
    credentialGroup: 'autoagendamiento',
    input: z
      .object({
        idUsuario: z.string().min(1),
        idSede: z.union([z.string(), z.number()]),
      })
      .strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'listarModalidades', args),
        'list_modalities',
      );
      if (!out.ok) return err(out.code, out.message);
      return ok(
        rows(out.data).map((r) => ({ idModalidad: r.idModalidad, descripcion: r.descripcion })),
      );
    },
  });

  const listAppointmentTypes = tool({
    name: 'mcp_himed_list_appointment_types',
    description: 'List enabled appointment types for a professional.',
    credentialGroup: 'autoagendamiento',
    input: z.object({ idUsuario: z.string().min(1) }).strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'listarTiposCitas', args),
        'list_appointment_types',
      );
      if (!out.ok) return err(out.code, out.message);
      return ok(
        rows(out.data).map((r) => ({ id: r.ID, nombre: r.nombre, recomendacion: r.recomendacion })),
      );
    },
  });

  const getAvailability = tool({
    name: 'mcp_himed_get_availability',
    description: 'Get available date/time slots for a professional at a sede from a start date.',
    credentialGroup: 'autoagendamiento',
    input: z
      .object({
        idUsuario: z.string().min(1),
        idSede: z.union([z.string(), z.number()]),
        fechaInicial: z.string().min(1).describe('DD-MM-YYYY'),
        fechaFinal: z.string().optional().describe('DD-MM-YYYY or "none"'),
        // Kept so existing callers still validate; the wire always asks for `json` (availabilitySlots).
        forma: z.enum(['texto']).default('texto'),
      })
      .strict(),
    handler: async (args, ctx) => {
      // A single-day request (fechaFinal = fechaInicial — "el lunes 12") gets a 400 from HiMed (live
      // 2026-10-07). Ask for [day, day+1] on the wire and keep only that day below.
      const singleDay = args.fechaFinal !== undefined && args.fechaFinal === args.fechaInicial;
      const wireFechaFinal = singleDay
        ? (nextDay(args.fechaInicial) ?? 'none')
        : (args.fechaFinal ?? 'none');
      const out = unwrapHimedScheduling(
        // HiMed keys the professional on `idEspecialista` for availability (not `idUsuario`, which it
        // rejects as missing — sandbox 2026-10-01 + Autoagendamiento docs). The agent-facing input stays
        // `idUsuario` (what list_professionals returns); map it to the wire field here.
        // `idSede` goes as a string: consultarDisponibilidad answers 400 to a numeric one, which is
        // exactly what list_locations hands the agent (sandbox 2026-10-06).
        await call(ctx, 'consultarDisponibilidad', {
          idEspecialista: args.idUsuario,
          idSede: String(args.idSede),
          fechaInicial: args.fechaInicial,
          fechaFinal: wireFechaFinal,
          forma: 'json',
        }),
        'get_availability',
      );
      if (!out.ok) return err(out.code, out.message);
      // HiMed repeats the same slot across rows, and still lists today's slots after they started
      // (live 2026-10-06: 11:00 offered at 12:36). Offer each future slot once. An unparseable slot
      // is kept — dropping it silently would hide availability HiMed did report.
      const seen = new Set<string>();
      const cutoff = now().getTime();
      return ok(
        availabilitySlots(out.data).filter((r) => {
          if (singleDay && String(r.fecha) !== args.fechaInicial) return false;
          const at = slotInstant(r.fecha, r.hora);
          if (at && at.getTime() <= cutoff) return false;
          const key = `${String(r.fecha)} ${String(r.hora)}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
      );
    },
  });

  const createAppointment = tool({
    name: 'mcp_himed_create_appointment',
    description: 'Book an appointment for an existing patient. Confirm the patient exists first.',
    credentialGroup: 'autoagendamiento',
    // Intentionally NO identityPolicy: booking a NEW appointment must work for a patient who is not
    // verified yet (the common first contact). Booking neither reads nor cancels anyone's data — the
    // worst case is a spurious appointment the clinic sees and manages. The leak the gate exists for
    // is reading/cancelling an existing patient's data, which stays protected (cancel/list below).
    input: z
      .object({
        idPaciente: z.string().min(4).max(20),
        idSede: z.union([z.string(), z.number()]),
        idUsuario: z.string().min(1),
        fechaCita: z.string().min(1).describe('DD-MM-YYYY'),
        horaInicioCita: z.string().min(1).describe('HH:mm:ss'),
        modalidadAtencion: z.union([z.string(), z.number()]),
        idTipoCita: z.union([z.string(), z.number()]).optional(),
        tipo: z.enum(['paciente', 'usuario']).default('paciente'),
        observaciones: z.string().optional(),
        nombrePideCita: z.string().optional(),
        apellidoPideCita: z.string().optional(),
        // Required: who is asking for the appointment is a clinical-record fact the agent states from
        // the conversation, never one this server assumes for it.
        parentescoPideCita: z
          .string()
          .min(1)
          .describe(
            'Relationship of whoever asks for the appointment to the patient (HiMed catalog code): ' +
              '15 = the patient books their own, 17 = unknown. Ask if it is not clear.',
          ),
      })
      .strict(),
    handler: async (args, ctx) => {
      // `strModulo:'himed'` and the canonical field spellings are sandbox-verified.
      const out = unwrapHimedScheduling(
        await call(ctx, 'CrearCita', { ...args, strModulo: 'himed' }),
        'create_appointment',
      );
      return out.ok ? ok(out.data) : err(out.code, out.message);
    },
  });

  const listPatientAppointments = tool({
    name: 'mcp_himed_list_patient_appointments',
    description:
      "List a patient's appointments (also the primitive the reminder verifier re-reads).",
    credentialGroup: 'autoagendamiento',
    // Each result item carries its `idCita` (`[{ idCita, textoCita }]`), so a patient who has not been
    // verified still sees the citas THEY booked through this channel (the consumer filters the list to
    // owned records); everything else on that cédula stays withheld until Tier 2.
    identityPolicy: {
      ...actsOnPatient('idPaciente'),
      ownedResultField: 'idCita',
      recordOwnershipKind: 'himed:cita',
    },
    input: z
      .object({
        idPaciente: z.string().min(4).max(20),
        forma: z.string().default('texto'),
      })
      .strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'citasPaciente', args),
        'list_patient_appointments',
      );
      return out.ok ? ok(out.data) : err(out.code, out.message);
    },
  });

  const cancelAppointment = tool({
    name: 'mcp_himed_cancel_appointment',
    description: "Cancel a patient's appointment.",
    credentialGroup: 'autoagendamiento',
    // Subject-bound on the patient (Tier 2: a verified cédula) AND record-ownership on the cita
    // (Tier 1): a patient may cancel an appointment THEY booked through this channel even before the
    // clinic has verified them, while cancelling anyone else's stays gated.
    identityPolicy: {
      ...actsOnPatient('idPaciente'),
      recordOwnershipField: 'idCita',
      recordOwnershipKind: 'himed:cita',
    },
    input: z
      .object({
        idCita: z.string().min(1),
        // HiMed rejects a cancel without the patient ("No se ha proporcionado el valor del campo
        // 'idPaciente'" — sandbox 2026-10-01), so it is required. Sending it is always safe — the cancel
        // flow has the patient in hand.
        idPaciente: z.string().min(4).max(20),
      })
      .strict(),
    handler: async (args, ctx) => {
      const out = unwrapHimedScheduling(
        await call(ctx, 'cancelarCita', args),
        'cancel_appointment',
      );
      return out.ok ? ok(out.data) : err(out.code, out.message);
    },
  });

  return [
    createPatient,
    updatePatient,
    changePatientDocument,
    listLocations,
    listDoctors,
    patientExists,
    listSpecialties,
    listProfessionals,
    listModalities,
    listAppointmentTypes,
    getAvailability,
    createAppointment,
    listPatientAppointments,
    cancelAppointment,
    verifyDemograficos,
    verifyAutoagendamiento,
  ];
}
