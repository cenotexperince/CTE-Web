import { supabase } from "./supabase.js";
import { randomUUID } from "node:crypto";

const filename = `TEST-CET-STORAGE-${randomUUID()}.pdf`;
const testPath = `pruebas/${filename}`;

// PDF mínimo de prueba, sin datos personales.
const pdf = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF",
  "utf8"
);

async function probarStorage() {
  let uploaded = false;

  try {
    console.log("🐢 Iniciando prueba de Storage CET...");

    const { data, error } = await supabase.storage
      .from("cet-documentos")
      .upload(testPath, pdf, {
        contentType: "application/pdf",
        upsert: false
      });

    if (error) throw error;

    uploaded = true;
    console.log("✅ Archivo subido:", data.path);

    const { data: files, error: listError } =
      await supabase.storage
        .from("cet-documentos")
        .list("pruebas", { search: filename });

    if (listError) throw listError;

    if (!files?.some(file => file.name === filename)) {
      throw new Error("No se encontró el archivo en Storage.");
    }

    console.log("✅ Archivo verificado en el bucket.");
    console.log("🎉 PRUEBA DE STORAGE CET COMPLETADA.");

  } catch (error) {
    console.error("❌ Error en la prueba:", error.message);
    process.exitCode = 1;

  } finally {
    if (uploaded) {
      const { error } = await supabase.storage
        .from("cet-documentos")
        .remove([testPath]);

      if (error) {
        console.error("❌ No se pudo eliminar el archivo:", error.message);
        process.exitCode = 1;
      } else {
        console.log("🧹 Archivo temporal eliminado.");
      }
    }
  }
}

probarStorage().catch(error => {
  console.error("❌ Error inesperado:", error.message);
  process.exitCode = 1;
});
