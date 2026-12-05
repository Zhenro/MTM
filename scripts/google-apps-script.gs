/**
 * MU RACE COMMAND CENTER — Google Sheets Auto-Sync Receiver (Apps Script)
 *
 * INSTRUCCIONES (2 minutos, una sola vez):
 * 1. Crea una Hoja de Cálculo en Google Sheets (ej. "MTM Carrera 1800 - Auditoria").
 * 2. Compártela en modo "Cualquier persona con el enlace -> Lector" para que toda la party pueda verla.
 * 3. Ve a: Extensiones -> Apps Script.
 * 4. Borra el código de ejemplo, pega TODO este archivo y guarda (Ctrl+S).
 * 5. Clic en "Implementar" -> "Nueva implementación" -> Tipo: "Aplicación web":
 *      - Ejecutar como: "Yo"
 *      - Quién tiene acceso: "Cualquier persona"
 * 6. Autoriza permisos y copia la URL (termina en /exec).
 * 7. Crea el archivo data/sheets.secret.json en la PC de JhonRamirez con:
 *      { "webhookUrl": "TU_URL_DE_APPS_SCRIPT_AQUI", "secret": "MTM1800" }
 *
 * ¡Listo! Cada corte horario llenará automáticamente 3 pestañas:
 *   - Top30_Actual    : Foto en vivo del Top 30 con %/h, BOL y alertas
 *   - Resumen_Partys  : Histórico hora a hora de las 5 partys lado a lado (ideal para gráficos)
 *   - Cortes_Detalle  : Registro completo por PJ y corte para fórmulas/tablas dinámicas
 */

const SHARED_SECRET = 'MTM1800';

function getOrCreateSheet(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#1e293b')
      .setFontColor('#f8fafc');
  } else if (sh.getLastRow() === 0) {
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#1e293b')
      .setFontColor('#f8fafc');
  }
  return sh;
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (SHARED_SECRET && body.secret !== SHARED_SECRET) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();

    // 1. Pestaña Resumen_Partys (1 fila por corte con las 5 partys lado a lado)
    const partyHeaders = [
      'Fecha_ISO', 'Corte_Oficial', 'Min_Ventana',
      'MiParty_Corte%', 'MiParty_%/h', 'MiParty_Var%',
      'Rival_Corte%', 'Rival_%/h', 'Rival_Var%',
      'Party3_Corte%', 'Party3_%/h', 'Party3_Var%',
      'Party4_Corte%', 'Party4_%/h', 'Party4_Var%',
      'Party5_Corte%', 'Party5_%/h', 'Party5_Var%',
      'Tendencia_Global%', 'Evento_Global', 'Umbral_BOL%', 'Cortes_Aprendidos'
    ];
    const shPartys = getOrCreateSheet(ss, 'Resumen_Partys', partyHeaders);

    // Deduplicate by Corte_Oficial in column B
    const lastRowP = shPartys.getLastRow();
    let alreadyLogged = false;
    if (lastRowP >= 2 && body.officialCut) {
      const recentCuts = shPartys.getRange(Math.max(2, lastRowP - 15), 2, Math.min(16, lastRowP - 1), 1).getValues();
      for (let i = 0; i < recentCuts.length; i++) {
        if (String(recentCuts[i][0]) === String(body.officialCut)) {
          alreadyLogged = true;
          break;
        }
      }
    }

    if (!alreadyLogged && Array.isArray(body.partySummaryRow)) {
      shPartys.appendRow(body.partySummaryRow);
      const r = shPartys.getLastRow();
      // Highlight severe drops (<= -15%) in red, moderate drops (<= -7%) in yellow
      const varCols = [6, 9, 12, 15, 18];
      for (let i = 0; i < varCols.length; i++) {
        const cell = shPartys.getRange(r, varCols[i]);
        const val = Number(cell.getValue());
        if (!isNaN(val)) {
          if (val <= -15) cell.setBackground('#fecaca').setFontColor('#991b1b').setFontWeight('bold');
          else if (val <= -7) cell.setBackground('#fef08a').setFontColor('#854d0e').setFontWeight('bold');
          else if (val >= 12) cell.setBackground('#cffafe').setFontColor('#155e75').setFontWeight('bold');
          else cell.setBackground('#dcfce7').setFontColor('#166534');
        }
      }
    }

    // 2. Pestaña Cortes_Detalle (1 fila por PJ en el Top 30 + trackeados)
    const detailHeaders = [
      'Fecha_ISO', 'Corte_Oficial', 'Corte_Raza', 'Min_Reales',
      'Rank', 'Personaje', 'Raza', 'Party', 'Nivel', 'Exp%',
      'Delta_Corte%', 'Tasa_Hora%/h', 'Base_Party%/h', 'Ratio_Modelo',
      'BOL', 'BOL_24h', 'Estado_Party'
    ];
    const shDetail = getOrCreateSheet(ss, 'Cortes_Detalle', detailHeaders);
    if (!alreadyLogged && Array.isArray(body.detailRows) && body.detailRows.length > 0) {
      const startRow = shDetail.getLastRow() + 1;
      shDetail.getRange(startRow, 1, body.detailRows.length, detailHeaders.length).setValues(body.detailRows);
    }

    // 3. Pestaña Top30_Actual (Vista en vivo sobreescrita cada corte)
    const liveHeaders = [
      'Rank', 'Personaje', 'Raza', 'Party', 'Nivel', 'Exp%',
      'Delta_Corte%', 'Tasa_Hora%/h', 'Base_Party%/h', 'Ratio_Modelo',
      'BOL', 'BOL_24h', 'Min_Reales', 'Corte_Oficial'
    ];
    const shLive = getOrCreateSheet(ss, 'Top30_Actual', liveHeaders);
    if (Array.isArray(body.liveTop30Rows) && body.liveTop30Rows.length > 0) {
      if (shLive.getLastRow() > 1) {
        shLive.getRange(2, 1, shLive.getLastRow() - 1, liveHeaders.length).clearContent().setBackground(null).setFontColor(null);
      }
      shLive.getRange(2, 1, body.liveTop30Rows.length, liveHeaders.length).setValues(body.liveTop30Rows);
      // Color rows for Mi Party (soft blue), Rival (soft rose), BOL (soft cyan)
      for (let i = 0; i < body.liveTop30Rows.length; i++) {
        const rowNum = i + 2;
        const party = String(body.liveTop30Rows[i][3] || '');
        const bol = String(body.liveTop30Rows[i][10] || '');
        const delta = Number(body.liveTop30Rows[i][6]);
        if (party === 'Mi Party') shLive.getRange(rowNum, 1, 1, liveHeaders.length).setBackground('#dbeafe');
        else if (party === 'Party Rival') shLive.getRange(rowNum, 1, 1, liveHeaders.length).setBackground('#ffe4e6');
        if (bol && bol !== '-') shLive.getRange(rowNum, 11).setBackground('#a5f3fc').setFontWeight('bold');
        if (!isNaN(delta) && delta <= 0) shLive.getRange(rowNum, 7, 1, 2).setBackground('#fecaca').setFontColor('#991b1b').setFontWeight('bold');
      }
    }

    return ContentService.createTextOutput(JSON.stringify({ ok: true, alreadyLogged, rows: (body.detailRows || []).length }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, service: 'MTM Race Command Center Sheets Receiver' }))
    .setMimeType(ContentService.MimeType.JSON);
}
