# Salakivi Treening

Mobiilile orienteeritud treeningäpp, arvutis laiem statistika- ja kava vaade. Ilma `.env` failita töötab kohaliku `localStorage`’iga; pilve jaoks on **Supabase** (vt `JUHEND.md`).

**Kasutusjuhend (PDF):** [docs/Salakivi-Treening-kasutusjuhend.pdf](./docs/Salakivi-Treening-kasutusjuhend.pdf) — äpis ka Seaded → Kasutusjuhend. Pärast GitHub Pages deploy’t: https://salaargo.github.io/salakivi-treening/Salakivi-Treening-kasutusjuhend.pdf

## Käivitamine

```bash
npm install
npm run dev
```

Ava `http://localhost:43173`.

## Treeninguvoog

- **Start** on all, **STOPP** üleval paremal (ainult treeningu ajal): peatab pooleli harjutuse, tehtud seeriad jäävad ja trenni saab jätkata.
- **Segamini (kaks harjutust):** paus ainult pärast teist harjutust. Taimer käib kella järgi (`endsAt`) ja taastub ekraani avamisel.
- Järgmisel treeningul näitab valitud pink **eelmise korra viimast raskust**.
- Telefonis püstivaade (ei reageeri põõramisele); arvutis laiem paigutus ja **Ajalugu** tabel (ainult enda logid).
- **Nutikell:** Seaded → vali Galaxy või Apple. Mõlemal kellal on sama 6-kohaline kood avalehel ja treeningu ajal — toksa kood kellas. Kell jääb koodiekraanile seni, kuni kood on toksatud; ise sisse ei logi, isegi kui koodi otsimisega läheb aega. Pärast koodi võtab kell telefoni treeningu seisu. Hoia treeningäpp telefonis lahti. Treeningu ajal saad kellast valida järelejäänud harjutusi (toksa harjutus, siis Start). Apple Watchi treeningu ajal hoiab kell Safari lahti vaikse heliga; randme allavõtmisel ekraan siiski kustub. Kui trenn on läbi, näitab kell **Sauna**.
- **Tehtud** telefonis viib pausile järgmise seeria ootele. Tagasi nädalasse on ainult üleval **← Nädal**.
- **Faasid** on vabalt muudetavad: Seaded → Faasid.
- **Admin (Argo):** Seaded → kasutajate nimekiri. **Kopeeri kava endale** teeb teise kasutaja (nt Ardo) kavast koopia — tema kava jääb talle, logid jäävad. Enne esimest korda käivita `supabase/migration_archive_copy.sql`.
- **Nädala arhiiv:** iga nädala kava salvestatakse (kuni 8 nädalat). Seaded → Taasta eelmine nädal, kui kava kaob.
- Pärast paari tehtud harjutust **Start ei vali ise järgmist** — toksa harjutus, siis Start. Viimase harjutuse järel jääb **Sauna** ja telefonist saab päeva **Valmis**-nupuga lõpetada.

## Build

```bash
npm run build
```
