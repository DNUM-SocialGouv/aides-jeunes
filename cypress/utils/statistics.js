// Stub statistics so CI doesn't hit production, checked by checkCollected()

// vue-matomo throws if `window.Piwik` is missing once the script is loaded
const PIWIK_STUB = `
  var noop = function () {}
  window.Piwik = {
    getAsyncTracker: function () {
      return {
        trackPageView: noop,
        setCustomUrl: noop,
        setReferrerUrl: noop,
        enableLinkTracking: noop,
      }
    },
  }
`

const stub = () => {
  cy.intercept("GET", "**/piwik.js", {
    headers: { "content-type": "application/javascript" },
    body: PIWIK_STUB,
  }).as("matomo-script")
  cy.intercept("POST", "**/benefits", { body: {} }).as("stats-recorder")
}

const checkCollected = () => {
  cy.wait("@matomo-script")
  cy.window()
    .its("_paq")
    .should((paq) => {
      const showEvents = paq.filter(
        ([command, , action]) => command === "trackEvent" && action === "show",
      )
      expect(showEvents, "évènements Matomo « show »").to.have.length.above(0)
    })
  cy.wait("@stats-recorder")
    .its("request.body")
    .should((records) => {
      expect(records, "enregistrements du stats-recorder").to.have.length.above(
        0,
      )
      expect(records[0]).to.include({ event_type: "show" })
      expect(records[0].benefit_id).to.be.a("string")
    })
}

export default {
  stub,
  checkCollected,
}
